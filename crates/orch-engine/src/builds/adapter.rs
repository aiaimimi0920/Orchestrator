use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};

pub(super) const TARGET: &str = "x86_64-unknown-linux-gnu";
pub(super) const PROBE: &str =
    "fn main() { println!(\"orch-rust-ok\"); }\n#[test] fn smoke() { assert_eq!(2 + 3, 5); }\n";
const RUNNER: &str = include_str!("runner.py");

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Provider {
    CodexCloud,
    AntigravityRemote,
    MuseVm,
    Loom,
}

/// Manual transport only: this interface never launches an agent or opens a local shell.
pub(super) trait Adapter {
    fn login(self) -> &'static str;
    fn script(self, job: &Job, policy: Option<&Policy>) -> R<String>;
}
impl Adapter for Provider {
    fn login(self) -> &'static str {
        match self {
            Self::CodexCloud => "https://chatgpt.com/codex",
            Self::AntigravityRemote => "https://antigravity.google/docs/remote-agents/",
            Self::MuseVm => "https://muse.ai/",
            Self::Loom => "#resources/nodes",
        }
    }
    fn script(self, j: &Job, policy: Option<&Policy>) -> R<String> {
        let mut cfg = json!({"spec":j.spec()});
        if j.principal == "probe" {
            cfg["probe"] = json!(PROBE);
        } else {
            let p = policy.filter(|p| p.valid()).ok_or(INVALID)?;
            cfg["script"] = json!(p.script);
            cfg["output"] = json!(p.output);
        }
        let input = STANDARD.encode(encode(&cfg)?);
        Ok(format!(
            "python3 -I - <<'ORCH_CLOUD_PY'\n{}\nORCH_CLOUD_PY",
            RUNNER
                .replace("\r\n", "\n")
                .replace("__ORCH_INPUT__", &input)
        ))
    }
}

#[derive(PartialEq, Eq, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Spec {
    pub id: String,
    pub resource_id: String,
    pub provider: Provider,
    pub project: String,
    pub commit: String,
    pub profile: String,
    pub target: String,
    pub timeout_secs: u32,
}
#[derive(PartialEq, Eq, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Platform {
    os: String,
    arch: String,
    toolchain: String,
    cpu: Option<u32>,
    memory_mib: Option<u64>,
    disk_mib: Option<u64>,
}
#[derive(PartialEq, Eq, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Manifest {
    spec: Spec,
    pub exit_code: i32,
    elapsed_ms: u64,
    filename: String,
    size: usize,
    sha256: String,
    toolchain: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Receipt {
    pub manifest: Manifest,
    pub platform: Platform,
    pub lines: Vec<String>,
    zip_base64: String,
}

impl Platform {
    pub fn compatible(&self, j: &Job) -> bool {
        j.platform.as_ref().is_some_and(|p| {
            p.os == self.os && p.arch == self.arch && p.toolchain == self.toolchain
        })
    }
}
impl Receipt {
    pub fn verify(&self, j: &Job) -> R<()> {
        let m = &self.manifest;
        let p = &self.platform;
        let ok = m.exit_code == 0;
        if m.spec != j.spec()
            || m.elapsed_ms > u64::from(j.timeout_secs) * 1000
            || m.toolchain != p.toolchain
            || !label(&p.toolchain)
            || p.os != "Linux"
            || p.arch != "x86_64"
            || (ok && !p.toolchain.as_bytes()[0].is_ascii_digit())
            || ok
                && j.platform
                    .as_ref()
                    .is_some_and(|hw| hw.toolchain != p.toolchain)
            || self.lines.len() > 128
            || self.lines.iter().any(|s| !safe_line(s))
            || self.lines.is_empty()
            || m.filename != "build.zip"
            || m.size > 1_048_576
            || self.zip_base64.len() > 1_398_104
        {
            return Err("build receipt does not match request".into());
        }
        if !ok {
            if m.size != 0 || !self.zip_base64.is_empty() || !m.sha256.is_empty() {
                return Err(INVALID.into());
            }
            return Ok(());
        }
        let bytes = STANDARD.decode(&self.zip_base64).map_err(|_| INVALID)?;
        if bytes.len() != m.size
            || sha(&bytes) != m.sha256
            || !valid_zip(&bytes)
            || !self.lines.iter().any(|s| s == "source ok")
            || self.lines.iter().any(|s| s.ends_with(" failed"))
            || !self.lines.iter().any(|s| s == "build ok")
            || (j.principal == "probe" && !self.lines.iter().any(|s| s == "test ok"))
        {
            return Err("invalid build ZIP, hash or verification evidence".into());
        }
        Ok(())
    }
}

// Never forward arbitrary console text, environment variables, secrets or paths.
fn safe_line(s: &str) -> bool {
    matches!(
        s,
        "source ok"
            | "build ok"
            | "test ok"
            | "build failed"
            | "test failed"
            | "output failed"
            | "source failed"
            | "toolchain failed"
            | "rustc lookup failed"
            | "cargo lookup failed"
    ) || s
        .strip_prefix("rustc E")
        .is_some_and(|n| n.len() == 4 && n.bytes().all(|b| b.is_ascii_digit()))
}

// Exactly Python's ZIP_STORED single regular file, no extra fields, links,
// paths, comments or trailing data. No extraction or execution on the Hub.
fn valid_zip(b: &[u8]) -> bool {
    if b.len() < 118 + 64 {
        return false;
    }
    let len = b.len() - 118;
    let (local, tail) = b.split_at(40);
    let (payload, tail) = tail.split_at(len);
    let (central, end) = tail.split_at(56);
    let size = (len as u32).to_le_bytes();
    let crc = crc32(payload).to_le_bytes();
    local[..14] == *b"PK\x03\x04\x14\0\0\0\0\0\0\0!\0"
        && local[14..18] == crc
        && local[18..22] == size
        && local[22..26] == size
        && local[26..] == *b"\x0a\0\0\0result.bin"
        && central[..6] == *b"PK\x01\x02\x14\x03"
        && central[6..32] == local[4..30]
        && central[32..46] == *b"\0\0\0\0\0\0\0\0\x80\x81\0\0\0\0"
        && central[46..] == *b"result.bin"
        && end[..16] == *b"PK\x05\x06\0\0\0\0\x01\0\x01\0\x38\0\0\0"
        && end[16..20] == ((len + 40) as u32).to_le_bytes()
        && end[20..] == [0, 0]
        && payload.starts_with(b"\x7fELF\x02\x01\x01")
        && payload[18..20] == [62, 0]
}
fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = !0u32;
    for &b in bytes {
        crc ^= u32::from(b);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb88320 & 0u32.wrapping_sub(crc & 1));
        }
    }
    !crc
}
