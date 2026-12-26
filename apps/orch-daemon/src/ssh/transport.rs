use super::*;
use std::process::Stdio;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

const RUNNER: &str = include_str!("runner.py");
#[cfg(windows)]
const CLIENT: &str = r"C:\Windows\System32\OpenSSH\ssh.exe";
#[cfg(not(windows))]
const CLIENT: &str = "/usr/bin/ssh";

fn client(target: &Target) -> Command {
    let mut cmd = Command::new(CLIENT);
    let trust = target.known_hosts.replace('\\', "/");
    cmd.args([
        "-F",
        "none",
        "-T",
        "-a",
        "-x",
        "-oBatchMode=yes",
        "-oStrictHostKeyChecking=yes",
        "-oIdentitiesOnly=yes",
        "-oIdentityAgent=none",
        "-oPreferredAuthentications=publickey",
        "-oGlobalKnownHostsFile=none",
        "-oUpdateHostKeys=no",
        "-oClearAllForwardings=yes",
        "-oConnectTimeout=6",
        "-oConnectionAttempts=1",
        "-oServerAliveInterval=5",
        "-oServerAliveCountMax=2",
    ])
    .arg(format!("-oUserKnownHostsFile=\"{trust}\""))
    .args([
        "-i",
        &target.identity_file,
        "-l",
        &target.user,
        "-p",
        &target.port.to_string(),
        "--",
        &target.host,
    ])
    .arg(format!(
        "python3 -I -c '{}'",
        RUNNER.replace("\r\n", "\n").replace('\'', "'\\''")
    ))
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd
}

async fn exchange<T: serde::de::DeserializeOwned>(
    target: &Target,
    mut request: serde_json::Value,
    limit: u64,
) -> Result<T> {
    ensure!(
        FsPath::new(&target.identity_file).is_file() && FsPath::new(&target.known_hosts).is_file(),
        "missing SSH trust file"
    );
    request["directory"] = json!(target.directory);
    let mut line = serde_json::to_vec(&request)?;
    line.push(b'\n');
    tokio::time::timeout(Duration::from_secs(limit), async {
        let mut child = client(target).spawn()?;
        // Keep the pipe open until completion. Dropping this future also drops ssh.
        let mut input = child.stdin.take().context("ssh stdin")?;
        input.write_all(&line).await?;
        let mut bytes = Vec::new();
        child
            .stdout
            .take()
            .context("ssh stdout")?
            .take(262145)
            .read_to_end(&mut bytes)
            .await?;
        ensure!(
            bytes.len() <= 262144 && child.wait().await?.success(),
            "SSH transport failed"
        );
        Ok(serde_json::from_slice(&bytes)?)
    })
    .await?
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Probe {
    cpu: f32,
    memory: u64,
    disk: u64,
}

pub(super) async fn probe(target: &Target) -> Result<NodeMetrics> {
    let data: Probe = exchange(target, json!({}), 12).await?;
    ensure!((0.0..=100.0).contains(&data.cpu), "bad CPU sample");
    Ok(NodeMetrics {
        cpu_usage_pct: data.cpu,
        free_mem_mib: data.memory,
        free_disk_gib: data.disk,
        active_tasks: 0,
        max_concurrency: 1,
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Outcome {
    pub code: Option<i32>,
    pub output: String,
    pub timeout: bool,
    pub truncated: bool,
}

pub(super) async fn run(target: &Target, task: &TaskRecord) -> Result<Outcome> {
    let TaskPayload::BuildTest { command, args, .. } = &task.req.payload else {
        anyhow::bail!("not a command")
    };
    let argv: Vec<_> = std::iter::once(command).chain(args).collect();
    let timeout = task.req.timeout_secs.unwrap_or(600).clamp(10, 7200);
    let result: Outcome =
        exchange(target, json!({"argv":argv,"timeout":timeout}), timeout + 15).await?;
    ensure!(
        result.timeout == result.code.is_none() && result.output.len() <= 98304,
        "invalid SSH result"
    );
    Ok(result)
}
