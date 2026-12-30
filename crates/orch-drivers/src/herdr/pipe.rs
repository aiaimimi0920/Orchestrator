//! One local first-instance pipe for the lifetime of a single visible host.
//! No Hub authority, task text or result travels in argv, files or the PTY.
use super::*;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};

#[link(name = "kernel32")]
extern "system" {
    fn GetNamedPipeClientProcessId(pipe: RawHandle, pid: *mut u32) -> i32;
    fn GetNamedPipeServerProcessId(pipe: RawHandle, pid: *mut u32) -> i32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> RawHandle;
    fn WaitForSingleObject(handle: RawHandle, milliseconds: u32) -> u32;
}

/// Keep the process object, not just a reusable PID. No termination rights.
pub(super) struct Host(OwnedHandle);
impl Host {
    pub fn open(pid: u32) -> Result<Self> {
        const SYNCHRONIZE: u32 = 0x0010_0000;
        // SAFETY: OpenProcess takes only values and returns a new, non-inheritable handle or NULL.
        let raw = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
        if raw.is_null() {
            return Err(std::io::Error::last_os_error().into());
        }
        // SAFETY: the successful call transfers unique ownership to this object.
        Ok(Self(unsafe { OwnedHandle::from_raw_handle(raw) }))
    }

    pub fn exited(&self) -> bool {
        // SAFETY: the process handle remains borrowed until the non-blocking wait returns.
        // A failed wait is NOT evidence that the host exited.
        unsafe { WaitForSingleObject(self.0.as_raw_handle(), 0) == 0 }
    }
}

pub(super) fn sandbox_name(writable: bool) -> &'static str {
    if writable {
        "workspace-write"
    } else {
        "read-only"
    }
}

// Neither the node's preflight nor the Core's resident host may inherit a
// supervisor's provider credentials, parent session or ordinary Codex home.
pub(super) fn codex_command(exe: &str, home: &str, writable: bool) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(exe);
    command.env_clear();
    for k in [
        "PATH",
        "PATHEXT",
        "SYSTEMROOT",
        "WINDIR",
        "COMSPEC",
        "SYSTEMDRIVE",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "HOME",
        "APPDATA",
        "LOCALAPPDATA",
        "PROGRAMDATA",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "USERNAME",
        "USERDOMAIN",
    ] {
        if let Some(v) = std::env::var_os(k) {
            command.env(k, v);
        }
    }
    command.env("CODEX_HOME", home).args([
        "--no-daemon",
        "--sandbox",
        sandbox_name(writable),
        "--ask-for-approval",
        "never",
        "app-server",
        "--stdio",
    ]);
    command
}

pub const PROGRESS: [&str; 5] = [
    "[Orchestrator] Verifying project and visible pane",
    "[Orchestrator] Starting approved session",
    "[Orchestrator] Turn running",
    "[Orchestrator] Interrupt requested",
    "[Orchestrator] Turn ended; check private receipt",
];

fn name(id: &str) -> Result<String> {
    ensure!(
        id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid pipe id"
    );
    Ok(format!(r"\\.\pipe\orch-herdr-{id}"))
}

pub(super) fn listen(id: &str) -> Result<NamedPipeServer> {
    Ok(ServerOptions::new()
        .first_pipe_instance(true)
        .max_instances(1)
        .reject_remote_clients(true)
        .create(name(id)?)?)
}

pub(super) async fn accept(server: &NamedPipeServer, expected: u32) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(8), server.connect()).await??;
    let mut pid = 0;
    // SAFETY: the connected server handle and the pid out pointer remain valid through this synchronous call.
    let ok = unsafe { GetNamedPipeClientProcessId(server.as_raw_handle(), &mut pid) };
    ensure!(
        ok != 0 && pid == expected && pid != 0,
        "unexpected Herdr host process"
    );
    Ok(())
}

pub(super) async fn receive(
    reader: &mut (impl AsyncBufRead + Unpin),
    buf: &mut Vec<u8>,
) -> Result<Value> {
    const LIMIT: usize = 2 * 1024 * 1024;
    loop {
        let bytes = reader.fill_buf().await?;
        ensure!(!bytes.is_empty(), "resident protocol disconnected");
        let end = bytes.iter().position(|b| *b == b'\n');
        let n = end.unwrap_or(bytes.len());
        ensure!(buf.len() + n <= LIMIT, "oversized resident frame");
        buf.extend_from_slice(&bytes[..n]);
        reader.consume(n + usize::from(end.is_some()));
        if end.is_some() {
            let frame = serde_json::from_slice(buf).context("invalid resident JSON frame")?;
            buf.clear();
            return Ok(frame);
        }
    }
}

pub(super) async fn send(writer: &mut (impl AsyncWrite + Unpin), value: &Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(value)?;
    ensure!(bytes.len() <= 2 * 1024 * 1024, "oversized resident request");
    bytes.push(b'\n');
    writer.write_all(&bytes).await?;
    writer.flush().await?;
    Ok(())
}

async fn relay(
    mut reader: impl AsyncBufRead + Unpin,
    mut writer: impl AsyncWrite + Unpin,
    from_node: bool,
) -> Result<()> {
    let mut buf = Vec::new();
    loop {
        let msg = receive(&mut reader, &mut buf).await?;
        match (from_node, msg["method"].as_str()) {
            (true, Some("turn/start")) => println!("{}", PROGRESS[2]),
            (true, Some("turn/interrupt")) => println!("{}", PROGRESS[3]),
            (false, Some("turn/completed")) => println!("{}", PROGRESS[4]),
            _ => {}
        }
        send(&mut writer, &msg).await?;
    }
}

pub async fn run_host(server_pid: u32, id: &str) -> Result<()> {
    println!("{}", PROGRESS[0]);
    let client = ClientOptions::new().open(name(id)?)?;
    let mut pid = 0;
    // SAFETY: the connected client handle is borrowed and pid is a valid out parameter.
    let ok = unsafe { GetNamedPipeServerProcessId(client.as_raw_handle(), &mut pid) };
    ensure!(
        ok != 0 && pid != 0 && pid == server_pid,
        "unverified node process"
    );
    let (reader, mut writer) = tokio::io::split(client);
    let mut reader = BufReader::new(reader);
    let hello = tokio::time::timeout(
        Duration::from_secs(30),
        receive(&mut reader, &mut Vec::new()),
    )
    .await??;
    let exe = hello["codex"].as_str().context("missing adapter")?;
    let writable = hello["writable"]
        .as_bool()
        .context("missing resident policy")?;
    let home = hello["codex_home"]
        .as_str()
        .context("missing private Codex home")?;
    ensure!(
        Path::new(exe).is_absolute() && Path::new(home).is_absolute(),
        "non-local adapter"
    );
    ensure!(
        hello["address"].as_str() == Some(std::env::var("HC_TERMINAL_ID")?.as_str()),
        "address mismatch"
    );
    job::join_self(
        hello["job"]
            .as_str()
            .context("missing private resident job")?,
    )?;
    send(&mut writer, &json!({"contained":true})).await?;
    println!("{}", PROGRESS[1]);
    let mut child = codex_command(exe, home, writable)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let input = child.stdin.take().unwrap();
    let output = BufReader::new(child.stdout.take().unwrap());
    // Each direction is bounded by the kernel pipe. Never route an agent's
    // raw output to this visible terminal, including on malformed input.
    tokio::select! {
        r=relay(reader,input,true)=>r,
        r=relay(output,writer,false)=>r,
        r=child.wait()=>{r?;bail!("resident process exited")},
    }
}
