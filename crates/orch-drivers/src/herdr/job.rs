//! Per-session Windows containment. Only the authenticated host joins itself,
//! before spawning the adapter. No process selected by PID is ever terminated.
use super::*;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::null;
use windows_sys::Win32::{
    Foundation::{GetLastError, SetLastError, ERROR_ALREADY_EXISTS},
    System::{
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            OpenJobObjectW, SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        SystemServices::JOB_OBJECT_ASSIGN_PROCESS,
        Threading::GetCurrentProcess,
    },
};

fn name(id: &str) -> Result<Vec<u16>> {
    ensure!(
        id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid resident job id"
    );
    Ok(format!("Local\\orch-herdr-job-{id}\0")
        .encode_utf16()
        .collect())
}

fn create(id: &str) -> Result<OwnedHandle> {
    let wide = name(id)?;
    // SAFETY: NUL-terminated name, default security, non-inheritable handle.
    let (raw, error) = unsafe {
        SetLastError(0);
        let job = CreateJobObjectW(null(), wide.as_ptr());
        (job, GetLastError())
    };
    if raw.is_null() {
        return Err(std::io::Error::from_raw_os_error(error as i32).into());
    }
    // SAFETY: the successful call transfers one handle even for an existing job.
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    ensure!(error != ERROR_ALREADY_EXISTS, "resident job already exists");
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: the buffer matches the selected class and lives through this call.
    let ok = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            std::ptr::addr_of!(limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(job)
}

/// Called only in the new visible host. A machine that disallows nested
/// jobs cannot run this adapter. Never fall back to an uncontained child.
pub(super) fn join_self(id: &str) -> Result<()> {
    let wide = name(id)?;
    // SAFETY: valid NUL-terminated name, no inheritance or termination rights.
    let raw = unsafe { OpenJobObjectW(JOB_OBJECT_ASSIGN_PROCESS, 0, wide.as_ptr()) };
    if raw.is_null() {
        return Err(std::io::Error::last_os_error().into());
    }
    // SAFETY: own the new handle until assignment, then drop it before spawn.
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    // SAFETY: the only target is this process, via its pseudo-handle.
    if unsafe { AssignProcessToJobObject(job.as_raw_handle(), GetCurrentProcess()) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

pub(super) struct Guard {
    pub id: String,
    watcher: tokio::task::JoinHandle<()>,
}

impl Guard {
    pub fn new(terminal: placement::Terminal) -> Result<Self> {
        let id = nonce()?;
        let job = create(&id)?;
        // The node retains the sole durable job handle. An operator closing
        // an idle pane must also retire descendants while the Hub is offline.
        let watcher = tokio::spawn(async move {
            while !terminal.exited() {
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            drop(job);
        });
        Ok(Self { id, watcher })
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        // Dropping a JoinHandle alone would detach the watcher.
        self.watcher.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preexisting_or_malformed_job_is_never_adopted() {
        let id = nonce().unwrap();
        let original = create(&id).unwrap();
        assert!(create(&id).is_err());
        assert!(name("wrong").is_err());
        drop(original);
        assert!(create(&id).is_ok());
    }
}
