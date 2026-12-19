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
    let code = Command::new(env!("FIXTURE_NODE"))
        .arg(env!("FIXTURE_SCRIPT"))
        .arg(dir)
        .args(std::env::args_os().skip(1))
        .status()
        .unwrap()
        .code()
        .unwrap_or(1);
    std::process::exit(code);
}
