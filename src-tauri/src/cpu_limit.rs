// Keeps background encodes (the "Optimizing" copies) within the share of the CPU
// the user allows (#70).
//
// The limit is a percentage of the whole CPU, as Task Manager shows it, and can
// be changed while an encode is running:
//
//   - Windows enforces it for us: the process goes into a job object with a hard
//     CPU rate cap.
//   - Elsewhere the process is paused for part of every 100 ms. Running 40% of
//     the time, it can't use more than 40% of the CPU.

use std::process::Child;
use std::sync::atomic::{AtomicU32, Ordering};
use std::thread;
use std::time::Duration;

const MIN_PERCENT: u32 = 5;
static LIMIT: AtomicU32 = AtomicU32::new(100);

/// How long one `Throttle::wait` takes.
const TICK: Duration = Duration::from_millis(100);

/// The most CPU background encodes may use, in percent. 100 = no limit.
#[tauri::command]
pub fn set_background_cpu_limit(percent: u32) {
    LIMIT.store(percent.clamp(MIN_PERCENT, 100), Ordering::Relaxed);
}

/// Holds one child process to the limit for as long as `wait` is being called.
#[cfg(windows)]
pub struct Throttle {
    /// None when Windows wouldn't give us a job; the encode then runs unlimited.
    job: Option<Job>,
    applied: u32,
}

#[cfg(windows)]
struct Job(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) {
        unsafe { windows_sys::Win32::Foundation::CloseHandle(self.0) };
    }
}

#[cfg(windows)]
impl Job {
    fn holding(child: &Child) -> Option<Job> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW};
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return None;
            }
            let job = Job(handle);
            (AssignProcessToJobObject(job.0, child.as_raw_handle() as _) != 0).then_some(job)
        }
    }

    fn cap(&self, percent: u32) -> bool {
        use windows_sys::Win32::System::JobObjects::{
            JobObjectCpuRateControlInformation, SetInformationJobObject,
            JOBOBJECT_CPU_RATE_CONTROL_INFORMATION, JOB_OBJECT_CPU_RATE_CONTROL_ENABLE,
            JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,
        };
        unsafe {
            let mut info: JOBOBJECT_CPU_RATE_CONTROL_INFORMATION = std::mem::zeroed();
            info.ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP;
            // In hundredths of a percent of the whole CPU.
            info.Anonymous.CpuRate = percent * 100;
            SetInformationJobObject(
                self.0,
                JobObjectCpuRateControlInformation,
                &info as *const _ as *const _,
                std::mem::size_of_val(&info) as u32,
            ) != 0
        }
    }
}

#[cfg(windows)]
impl Throttle {
    pub fn new(child: &Child) -> Self {
        let mut throttle = Throttle { job: Job::holding(child), applied: 100 };
        throttle.apply();
        throttle
    }

    fn apply(&mut self) {
        let limit = LIMIT.load(Ordering::Relaxed);
        if limit == self.applied {
            return;
        }
        self.applied = limit; // once per change, even if it fails
        if !self.job.as_ref().is_some_and(|job| job.cap(limit)) {
            eprintln!("[cpu_limit] couldn't limit ffmpeg to {limit}% CPU");
        }
    }

    /// Sleep until the next poll of `_child`, applying any change to the limit.
    pub fn wait(&mut self, _child: &Child) {
        self.apply();
        thread::sleep(TICK);
    }
}

#[cfg(not(windows))]
pub struct Throttle;

#[cfg(not(windows))]
impl Throttle {
    pub fn new(_child: &Child) -> Self {
        Throttle
    }

    /// Sleep until the next poll of `child`, pausing it for its share of that.
    /// The caller hasn't reaped the child yet, so its pid is still its own.
    pub fn wait(&mut self, child: &Child) {
        let limit = LIMIT.load(Ordering::Relaxed);
        let run = TICK * limit / 100;
        thread::sleep(run);
        if limit < 100 {
            let pid = child.id() as libc::pid_t;
            unsafe { libc::kill(pid, libc::SIGSTOP) };
            thread::sleep(TICK - run);
            unsafe { libc::kill(pid, libc::SIGCONT) };
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::io::AsRawHandle;
    use std::time::Instant;
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::GetProcessTimes;

    fn cpu_seconds(child: &Child) -> f64 {
        let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
        let ok = unsafe {
            GetProcessTimes(child.as_raw_handle() as _, &mut created, &mut exited, &mut kernel, &mut user)
        };
        assert_ne!(ok, 0);
        let secs = |t: FILETIME| ((t.dwHighDateTime as u64) << 32 | t.dwLowDateTime as u64) as f64 / 1e7;
        secs(kernel) + secs(user)
    }

    /// Share of one core `child` uses over the next couple of seconds.
    fn core_share(child: &Child, throttle: &mut Throttle) -> f64 {
        throttle.wait(child);
        let (start, before) = (Instant::now(), cpu_seconds(child));
        while start.elapsed() < Duration::from_secs(2) {
            throttle.wait(child);
        }
        (cpu_seconds(child) - before) / start.elapsed().as_secs_f64()
    }

    #[test]
    fn limit_holds_and_can_change_while_running() {
        // One busy core, so the limits are picked relative to that.
        let cores = thread::available_parallelism().unwrap().get() as f64;
        let mut child = crate::command("powershell")
            .args(["-NoProfile", "-Command", "while ($true) {}"])
            .spawn()
            .unwrap();
        thread::sleep(Duration::from_secs(2));
        let mut throttle = Throttle::new(&child);

        set_background_cpu_limit(100);
        let free = core_share(&child, &mut throttle);
        // Straight into the job: MIN_PERCENT of a many-core CPU can exceed one core.
        let half_core = ((50.0 / cores).floor() as u32).max(1);
        assert!(throttle.job.as_ref().unwrap().cap(half_core));
        let limited = core_share(&child, &mut throttle);
        assert!(throttle.job.as_ref().unwrap().cap(100));
        let freed = core_share(&child, &mut throttle);

        let _ = child.kill();
        let _ = child.wait();
        eprintln!("cores {cores}, cap {half_core}%: free {free:.2}, limited {limited:.2}, freed {freed:.2}");
        let allowed = half_core as f64 / 100.0 * cores;
        assert!(free > allowed * 1.3, "not busy enough to tell");
        assert!(limited < allowed * 1.25, "over the limit");
        assert!(freed > allowed * 1.3, "limit wasn't lifted");
    }
}
