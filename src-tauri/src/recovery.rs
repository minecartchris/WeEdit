// Brings the editor back when its web page dies.
//
// WeEdit's whole UI is a web page inside the OS webview. On Windows that page
// runs in separate WebView2 processes, and those can be killed or lose their
// drawing surface while a laptop sleeps. Nothing in wry/tauri listens for that,
// so the window just stayed blank white until the app was restarted by hand
// (#67). Two things cover it:
//
//   1. WebView2 tells us when one of its processes dies: reload the page, or
//      restart the app when the browser process itself is gone (a webview can't
//      be used after that).
//   2. After the computer wakes up, make the webview draw again, then check that
//      the page still answers. If it doesn't, reload it.
//
// Either way a marker file is left for the page, which reopens the project that
// was open (see src/lib/recovery.ts).

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Manager};

const MARKER: &str = "recover-after-crash";

/// More recoveries than this within RETRY_WINDOW means the page dies every time
/// it loads. Stop then, rather than flash forever.
const MAX_RECOVERIES: usize = 3;
const RETRY_WINDOW: Duration = Duration::from_secs(120);
static RECENT: Mutex<Vec<Instant>> = Mutex::new(Vec::new());

/// How often the clock is checked, and how big a jump in it means "we slept".
const TICK: Duration = Duration::from_secs(5);
const SLEEP_GAP: Duration = Duration::from_secs(20);
/// How long the page gets to answer after waking. Generous, because a laptop is
/// busy for a while after it opens, and reloading a healthy page costs the user
/// their undo history.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(60);
const ASK_EVERY: Duration = Duration::from_secs(5);

/// Bumped by every answer from the page.
static ANSWERS: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Copy, PartialEq)]
#[cfg_attr(not(windows), allow(dead_code))]
enum How {
    Reload,
    Restart,
}

fn marker_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_local_data_dir().ok().map(|d| d.join(MARKER))
}

/// The page is up and rendering (its answer to `ask`).
#[tauri::command]
pub fn ui_alive() {
    ANSWERS.fetch_add(1, Ordering::Relaxed);
}

/// Was this page load caused by a recovery? Only true once per recovery.
#[tauri::command]
pub fn take_recovery(app: AppHandle) -> bool {
    marker_path(&app).is_some_and(|p| fs::remove_file(p).is_ok())
}

fn allowed_to_recover() -> bool {
    let Ok(mut recent) = RECENT.lock() else { return false };
    recent.retain(|t| t.elapsed() < RETRY_WINDOW);
    if recent.len() >= MAX_RECOVERIES {
        return false;
    }
    recent.push(Instant::now());
    true
}

fn recover(app: &AppHandle, how: How, why: &str) {
    if !allowed_to_recover() {
        eprintln!("[recovery] {why}, but it keeps happening; giving up");
        return;
    }
    eprintln!("[recovery] {why}; bringing the editor back");
    // The page was what finished these off (naming the output, starting the next
    // step). With it gone they'd only burn CPU and hold their files open.
    crate::cancel_all_ffmpeg();
    if let Some(path) = marker_path(app) {
        if let Some(dir) = path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let _ = fs::write(path, b"");
    }
    let app = app.clone();
    // Off the webview's own callback, with a moment for the old process to go.
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(500));
        let reloaded = how == How::Reload
            && app.get_webview_window("main").is_some_and(|w| w.reload().is_ok());
        if !reloaded {
            app.request_restart();
        }
    });
}

/// Ask the page to answer, if it's there and has drawn something.
fn ask(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.eval(
            "if (document.getElementById('root')?.childElementCount) window.__TAURI_INTERNALS__?.invoke('ui_alive')",
        );
    }
}

fn after_wake(app: &AppHandle) {
    redraw(app);
    let before = ANSWERS.load(Ordering::Relaxed);
    let mut waited = Duration::ZERO;
    while waited < ANSWER_TIMEOUT {
        ask(app);
        thread::sleep(ASK_EVERY);
        waited += ASK_EVERY;
        if ANSWERS.load(Ordering::Relaxed) != before {
            return;
        }
    }
    recover(app, How::Reload, "the page stopped answering after the computer woke up");
}

/// Watch for the wall clock jumping ahead between two ticks, which is what
/// sleep looks like from inside a process. Needs no OS-specific power events.
fn watch_for_wake(app: AppHandle) {
    thread::spawn(move || {
        let mut last = SystemTime::now();
        loop {
            thread::sleep(TICK);
            let now = SystemTime::now();
            let gap = now.duration_since(last).unwrap_or_default();
            if gap > TICK + SLEEP_GAP {
                after_wake(&app);
            }
            last = SystemTime::now();
        }
    });
}

pub fn init(app: &AppHandle) {
    watch_for_process_failure(app);
    watch_for_wake(app.clone());
}

/// Hide and show the webview, which makes WebView2 rebuild what it draws onto.
#[cfg(windows)]
fn redraw(app: &AppHandle) {
    let Some(w) = app.get_webview_window("main") else { return };
    if w.is_minimized().unwrap_or(false) {
        return; // it's rebuilt when the window comes back anyway
    }
    let _ = w.with_webview(|webview| unsafe {
        let controller = webview.controller();
        let _ = controller.SetIsVisible(false);
        let _ = controller.SetIsVisible(true);
    });
}

#[cfg(not(windows))]
fn redraw(_app: &AppHandle) {}

#[cfg(windows)]
fn watch_for_process_failure(app: &AppHandle) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
    };
    use webview2_com::ProcessFailedEventHandler;

    let Some(w) = app.get_webview_window("main") else { return };
    let app = app.clone();
    let _ = w.with_webview(move |webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else { return };
        let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            args.ProcessFailedKind(&mut kind)?;
            match kind {
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => {
                    recover(&app, How::Reload, "the page's process exited");
                }
                COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => {
                    recover(&app, How::Restart, "the webview's browser process exited");
                }
                // The GPU and helper processes are restarted by WebView2 itself.
                _ => {}
            }
            Ok(())
        }));
        let mut token = 0i64;
        if let Err(err) = core.add_ProcessFailed(&handler, &mut token) {
            eprintln!("[recovery] can't watch the webview: {err}");
        }
    });
}

#[cfg(not(windows))]
fn watch_for_process_failure(_app: &AppHandle) {}
