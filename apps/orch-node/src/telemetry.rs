use orch_protocol::NodeMetrics;
use std::path::{Path, PathBuf};

/// Zero-subprocess host telemetry sampler:
/// - Windows: `GlobalMemoryStatusEx`, `GetSystemTimes` delta, `GetDiskFreeSpaceExW`
/// - Linux: `/proc/meminfo`, `/proc/stat` kernel CPU jiffies delta (`/proc/loadavg` cold fallback), `libc::statvfs`
/// - macOS / other Unix: `libc::statvfs` volume free space.
pub(super) fn sample_live_node_metrics(
    base: &NodeMetrics,
    active_tasks: u32,
    disk_probe_path: &Path,
) -> NodeMetrics {
    let mut m = base.clone();
    m.active_tasks = active_tasks;
    #[cfg(target_os = "windows")]
    sample_windows(&mut m, disk_probe_path);
    #[cfg(target_os = "linux")]
    sample_linux(&mut m);
    #[cfg(unix)]
    sample_unix_disk(&mut m, disk_probe_path);
    #[cfg(not(any(target_os = "windows", unix)))]
    let _ = disk_probe_path;
    m
}

fn existing_probe_dir(disk_probe_path: &Path) -> Option<PathBuf> {
    std::path::absolute(disk_probe_path)
        .ok()
        .and_then(|abs| abs.ancestors().find(|p| p.exists()).map(Path::to_path_buf))
        .or_else(|| std::env::current_dir().ok())
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn parse_proc_meminfo_available_mib(meminfo: &str) -> Option<u64> {
    let mut mem_free_kib: Option<u64> = None;
    let mut buffers_kib = 0u64;
    let mut cached_kib = 0u64;
    for line in meminfo.lines() {
        if let Some(rest) = line.strip_prefix("MemAvailable:") {
            return rest
                .split_whitespace()
                .next()?
                .parse::<u64>()
                .ok()
                .map(|k| k / 1024);
        }
        if let Some(rest) = line.strip_prefix("MemFree:") {
            mem_free_kib = rest.split_whitespace().next().and_then(|s| s.parse().ok());
        } else if let Some(rest) = line.strip_prefix("Buffers:") {
            buffers_kib = rest
                .split_whitespace()
                .next()
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
        } else if let Some(rest) = line.strip_prefix("Cached:") {
            cached_kib = rest
                .split_whitespace()
                .next()
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
        }
    }
    mem_free_kib.map(|free| free.saturating_add(buffers_kib).saturating_add(cached_kib) / 1024)
}

/// Parses aggregate `/proc/stat` `cpu ...` counters into `(total_jiffies, idle_plus_iowait_jiffies)`.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn parse_proc_stat_cpu_totals(stat: &str) -> Option<(u64, u64)> {
    let line = stat
        .lines()
        .find(|l| l.starts_with("cpu ") || l.starts_with("cpu\t"))?;
    let mut cols = line
        .split_whitespace()
        .skip(1)
        .map(|c| c.parse::<u64>().ok());
    let user = cols.next()??;
    let nice = cols.next()??;
    let system = cols.next()??;
    let idle = cols.next()??;
    let iowait = cols.next().flatten().unwrap_or(0);
    let irq = cols.next().flatten().unwrap_or(0);
    let softirq = cols.next().flatten().unwrap_or(0);
    let steal = cols.next().flatten().unwrap_or(0);
    let idle_all = idle.saturating_add(iowait);
    let busy_all = user
        .saturating_add(nice)
        .saturating_add(system)
        .saturating_add(irq)
        .saturating_add(softirq)
        .saturating_add(steal);
    Some((busy_all.saturating_add(idle_all), idle_all))
}

pub(crate) fn cpu_delta_pct(prev: (u64, u64), cur: (u64, u64)) -> Option<f32> {
    let total_delta = cur.0.checked_sub(prev.0)?;
    if total_delta == 0 {
        return None;
    }
    let idle_delta = cur.1.saturating_sub(prev.1);
    let busy_delta = total_delta.saturating_sub(idle_delta);
    Some(((busy_delta as f64 / total_delta as f64) * 100.0).clamp(0.0, 100.0) as f32)
}

#[cfg(target_os = "windows")]
fn sample_windows(m: &mut NodeMetrics, disk_probe_path: &Path) {
    use std::os::windows::ffi::OsStrExt;
    use std::sync::Mutex;

    #[repr(C)]
    struct MemoryStatusEx {
        length: u32,
        memory_load: u32,
        total_phys: u64,
        avail_phys: u64,
        total_page_file: u64,
        avail_page_file: u64,
        total_virtual: u64,
        avail_virtual: u64,
        avail_extended_virtual: u64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct FileTime {
        low: u32,
        high: u32,
    }

    impl FileTime {
        fn to_u64(self) -> u64 {
            (u64::from(self.high) << 32) | u64::from(self.low)
        }
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(buffer: *mut MemoryStatusEx) -> i32;
        fn GetSystemTimes(
            idle_time: *mut FileTime,
            kernel_time: *mut FileTime,
            user_time: *mut FileTime,
        ) -> i32;
        fn GetDiskFreeSpaceExW(
            directory_name: *const u16,
            free_bytes_available_to_caller: *mut u64,
            total_number_of_bytes: *mut u64,
            total_number_of_free_bytes: *mut u64,
        ) -> i32;
    }

    static PREV_CPU: Mutex<Option<(u64, u64)>> = Mutex::new(None);

    let mut mem = MemoryStatusEx {
        length: std::mem::size_of::<MemoryStatusEx>() as u32,
        memory_load: 0,
        total_phys: 0,
        avail_phys: 0,
        total_page_file: 0,
        avail_page_file: 0,
        total_virtual: 0,
        avail_virtual: 0,
        avail_extended_virtual: 0,
    };
    // SAFETY: `mem` has `length` initialized to its exact repr(C) struct size.
    if unsafe { GlobalMemoryStatusEx(&mut mem) } != 0 {
        m.free_mem_mib = mem.avail_phys / (1024 * 1024);
    }

    let (mut idle, mut kernel, mut user) = (
        FileTime::default(),
        FileTime::default(),
        FileTime::default(),
    );
    // SAFETY: All three output pointers reference valid stack `FileTime` structs.
    if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } != 0 {
        // On Windows, `kernel_time` includes `idle_time`.
        let cur = (kernel.to_u64().saturating_add(user.to_u64()), idle.to_u64());
        let mut guard = PREV_CPU.lock().expect("cpu sample lock");
        if let Some(prev) = *guard {
            if let Some(pct) = cpu_delta_pct(prev, cur) {
                m.cpu_usage_pct = pct;
            }
        }
        *guard = Some(cur);
    }

    if let Some(dir) = existing_probe_dir(disk_probe_path) {
        let wide: Vec<u16> = dir
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut free_bytes = 0u64;
        // SAFETY: `wide` is NUL-terminated UTF-16 and `free_bytes` is a valid `u64` out-pointer.
        if unsafe {
            GetDiskFreeSpaceExW(
                wide.as_ptr(),
                &mut free_bytes,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        } != 0
        {
            m.free_disk_gib = free_bytes / (1024 * 1024 * 1024);
        }
    }
}

#[cfg(target_os = "linux")]
fn sample_linux(m: &mut NodeMetrics) {
    use std::sync::Mutex;
    static PREV_CPU: Mutex<Option<(u64, u64)>> = Mutex::new(None);

    if let Ok(meminfo) = std::fs::read_to_string("/proc/meminfo") {
        if let Some(mib) = parse_proc_meminfo_available_mib(&meminfo) {
            m.free_mem_mib = mib;
        }
    }
    let mut updated_from_delta = false;
    if let Ok(stat) = std::fs::read_to_string("/proc/stat") {
        if let Some(cur) = parse_proc_stat_cpu_totals(&stat) {
            let mut guard = PREV_CPU.lock().expect("linux cpu sample lock");
            if let Some(prev) = *guard {
                if let Some(pct) = cpu_delta_pct(prev, cur) {
                    m.cpu_usage_pct = pct;
                    updated_from_delta = true;
                }
            }
            *guard = Some(cur);
        }
    }
    if !updated_from_delta {
        if let Ok(loadavg) = std::fs::read_to_string("/proc/loadavg") {
            if let Some(load1_str) = loadavg.split_whitespace().next() {
                if let Ok(load1) = load1_str.parse::<f32>() {
                    let cores = std::thread::available_parallelism()
                        .map(|n| n.get() as f32)
                        .unwrap_or(4.0)
                        .max(1.0);
                    m.cpu_usage_pct = ((load1 / cores) * 100.0).clamp(0.0, 100.0);
                }
            }
        }
    }
}

#[cfg(unix)]
fn sample_unix_disk(m: &mut NodeMetrics, disk_probe_path: &Path) {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let Some(dir) = existing_probe_dir(disk_probe_path) else {
        return;
    };
    let Ok(c_path) = CString::new(dir.as_os_str().as_bytes()) else {
        return;
    };
    let mut vfs: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c_path` is a valid NUL-terminated C string and `vfs` is a valid stack struct.
    if unsafe { libc::statvfs(c_path.as_ptr(), &mut vfs) } == 0 {
        let block_size = if vfs.f_frsize > 0 {
            vfs.f_frsize as u64
        } else {
            vfs.f_bsize as u64
        };
        #[allow(clippy::unnecessary_cast)]
        let avail_blocks = vfs.f_bavail as u64;
        m.free_disk_gib = avail_blocks.saturating_mul(block_size) / (1024 * 1024 * 1024);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_telemetry_samples_bounded_cpu_and_real_memory_disk() {
        let base = NodeMetrics::default();
        let tmp = std::env::temp_dir();
        let first = sample_live_node_metrics(&base, 2, &tmp);
        assert_eq!(first.active_tasks, 2);
        assert!((0.0..=100.0).contains(&first.cpu_usage_pct));
        assert!(first.free_mem_mib > 0);
        assert!(first.free_disk_gib > 0);
        let second = sample_live_node_metrics(&first, 3, &tmp.join("nonexistent-leaf"));
        assert_eq!(second.active_tasks, 3);
        assert!((0.0..=100.0).contains(&second.cpu_usage_pct));
        assert!(second.free_mem_mib > 0);
        assert!(second.free_disk_gib > 0);
        let _ = parse_proc_meminfo_available_mib("");
        let _ = parse_proc_stat_cpu_totals("");
    }

    #[test]
    fn proc_stat_and_meminfo_parsers_compute_exact_deltas_and_fallbacks() {
        let stat_t0 = "cpu  1000 100 300 8400 200 0 0 0 0 0\ncpu0 500 50 150 4200 100 0 0 0 0 0\n";
        let stat_t1 = "cpu  1250 100 400 8950 300 0 0 0 0 0\n";
        let c0 = parse_proc_stat_cpu_totals(stat_t0).unwrap();
        let c1 = parse_proc_stat_cpu_totals(stat_t1).unwrap();
        assert_eq!(c0, (10_000, 8_600));
        assert_eq!(c1, (11_000, 9_250));
        // 1000 total delta, 650 idle+iowait delta => 350 busy => 35.0%
        let pct = cpu_delta_pct(c0, c1).unwrap();
        assert!((pct - 35.0).abs() < 0.01, "expected 35.0%, got {pct}");
        assert!(cpu_delta_pct(c1, c1).is_none());

        let modern_mem = "MemTotal:       32768000 kB\nMemFree:         2048000 kB\nMemAvailable:   16384000 kB\n";
        assert_eq!(parse_proc_meminfo_available_mib(modern_mem), Some(16_000));

        let legacy_mem =
            "MemTotal: 8192000 kB\nMemFree: 1024000 kB\nBuffers: 512000 kB\nCached: 2560000 kB\n";
        assert_eq!(parse_proc_meminfo_available_mib(legacy_mem), Some(4_000));
    }
}
