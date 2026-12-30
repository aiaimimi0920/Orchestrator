// Standalone shim for the Windows integration probe. Never resolves a real agent on PATH.
use std::process::Command;

// Read-only observer outside the host job. Hold the original process object
// across the experiment instead of looking up a possibly reused PID later.
fn observe(pid: u32) {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> RawHandle;
        fn WaitForSingleObject(handle: RawHandle, millis: u32) -> u32;
    }
    // SAFETY: SYNCHRONIZE only, no inheritance. Take ownership on success.
    let raw = unsafe { OpenProcess(0x0010_0000, 0, pid) };
    assert!(!raw.is_null());
    let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
    // SAFETY: both synchronous waits borrow the live handle.
    assert_eq!(
        unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) },
        258
    );
    println!("watching");
    let status = unsafe { WaitForSingleObject(handle.as_raw_handle(), 45000) };
    assert_eq!(status, 0);
}

fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("--hold") => return std::thread::sleep(std::time::Duration::from_secs(90)),
        Some("--observe") => return observe(std::env::args().nth(2).unwrap().parse().unwrap()),
        _ => {}
    }
    let dir = std::env::current_exe()
        .unwrap()
        .parent()
        .unwrap()
        .to_owned();
    let mut adapter = Command::new(env!("FIXTURE_NODE"));
    if let Some(host) = option_env!("FIXTURE_MANAGED_HOST") {
        let args: Vec<_> = std::env::args().skip(1).collect();
        if args.first().is_some_and(|arg| arg == "run") {
            // Do not pass the one-shot controller's stdout pipe to the host.
            // Only launch this fixture's pinned node with the private host argv.
            use std::os::windows::{io::AsRawHandle, process::CommandExt};
            use std::process::Stdio;
            #[link(name = "kernel32")]
            extern "system" {
                fn SetHandleInformation(
                    h: std::os::windows::io::RawHandle,
                    mask: u32,
                    flags: u32,
                ) -> i32;
            }
            // SAFETY: the process stdout handle is live; clear HANDLE_FLAG_INHERIT.
            assert_ne!(
                unsafe { SetHandleInformation(std::io::stdout().as_raw_handle(), 1, 0) },
                0
            );
            let start = args.iter().position(|s| s == "--").unwrap() + 1;
            assert_eq!(args.len(), start + 4);
            assert_eq!(
                std::fs::canonicalize(&args[start]).unwrap(),
                std::fs::canonicalize(host).unwrap()
            );
            assert_eq!(args[start + 1], "--herdr-host");
            let cwd = args.iter().position(|s| s == "--cwd").unwrap() + 1;
            let child = Command::new(host)
                .args(&args[start + 1..])
                .current_dir(&args[cwd])
                .env("HC_TERMINAL_ID", "tfixture")
                .creation_flags(0x08000000)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            adapter.env("FIXTURE_HOST_PID", child.id().to_string());
        }
    }
    let code = adapter
        .arg(env!("FIXTURE_SCRIPT"))
        .arg(dir)
        .args(std::env::args_os().skip(1))
        .status()
        .unwrap()
        .code()
        .unwrap_or(1);
    std::process::exit(code);
}
