// WeEdit — Tauri backend entry point.
//
// We expose a small set of plain fs commands instead of leaning on the
// tauri-plugin-fs scope system: project files live at user-chosen paths and the
// scope dance gets verbose fast. Phase 3 will add ffmpeg-sidecar commands here.

use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::ffi::OsStr;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{Emitter, Manager};

mod cpu_limit;
mod recovery;

// CREATE_NO_WINDOW: keeps spawned console programs (ffmpeg, ffprobe, net,
// yt-dlp) from flashing a cmd window on Windows. Without this, every subprocess
// pops a black console — and the importer/exporter spawn lots of them.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
// Other programs (and WeEdit itself) get the CPU first.
#[cfg(windows)]
const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;

/// Builds a `Command` that won't open a console window on Windows. Every
/// subprocess in this file goes through here instead of `Command::new` so the
/// no-window flag can't be forgotten at a call site.
fn command<S: AsRef<OsStr>>(program: S) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

// Cooperative-cancel flags for in-flight ffmpeg exports keyed by exportId.
// The exporting task polls its flag inside the wait-loop; `ffmpeg_cancel`
// flips it; the export then kills the child on the next poll tick.
// This avoids the previous race where cancel and the waiter both tried to
// take ownership of the same Child.
static FFMPEG_CANCEL_FLAGS: LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

// Path to the bundled-ffmpeg directory, set once in setup() from
// `app.path().resource_dir()`. Populated only in production builds where the
// installer copies binaries/* into the resources dir.
static BUNDLED_FFMPEG_DIR: LazyLock<Mutex<Option<PathBuf>>> =
    LazyLock::new(|| Mutex::new(None));

/// Helper that runs a closure on Tauri's blocking thread pool and unwraps the
/// JoinHandle so commands stay tidy. Subprocess spawning + child.wait() are
/// blocking calls — running them on the main async runtime backs up IPC and
/// freezes the UI, so every long-running command funnels through this.
async fn run_blocking<T, F>(label: &'static str, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("{label} task join error: {e}"))?
}

#[tauri::command]
fn read_project_file(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| format!("read failed: {e}"))
}

#[tauri::command]
fn write_project_file(path: String, content: String) -> Result<(), String> {
    if let Some(parent) = Path::new(&path).parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
    }
    fs::write(&path, content).map_err(|e| format!("write failed: {e}"))
}

#[tauri::command]
fn ensure_dir(path: String) -> Result<(), String> {
    fs::create_dir_all(&path).map_err(|e| format!("mkdir failed: {e}"))
}

#[tauri::command]
fn path_exists(path: String) -> bool {
    Path::new(&path).exists()
}

// ── Peer-to-peer media sync (collaboration) ──────────────────────────────────
//
// Files referenced by a project are content-addressed by streamed SHA-256 so a
// collaborator can recognise media it already has and fetch what it lacks over
// the WebRTC data path.
//
// Bytes move in BLOCKS (megabytes, not kilobytes) and cross the IPC boundary as
// raw bodies via Tauri's `Request`/`Response` rather than base64 JSON. The old
// base64-per-16-KiB path paid a 33% size inflation plus a JSON encode/decode on
// every chunk, which is a large part of why a multi-GB VOD took hours.
//
// Every block is self-describing: byte 0 is the codec, the rest is the payload.
// The sender tries deflate and keeps it only when the block actually shrinks, so
// uncompressed assets (WAV, PNG sequences, subtitles, intermediate codecs) ride
// compressed while already-compressed video skips the cost entirely.

/// Block payload is verbatim file bytes.
const MEDIA_CODEC_STORED: u8 = 0;
/// Block payload is deflate-compressed file bytes.
const MEDIA_CODEC_DEFLATE: u8 = 1;

/// Decode a path passed through an IPC header. Header values must be visible
/// ASCII, so the frontend sends the path URL-safe-base64'd to survive non-ASCII
/// filenames.
fn decode_header_path(request: &tauri::ipc::Request<'_>) -> Result<String, String> {
    use base64::Engine;
    let raw = request
        .headers()
        .get("x-weedit-path")
        .ok_or("missing x-weedit-path header")?
        .to_str()
        .map_err(|e| format!("bad x-weedit-path header: {e}"))?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(raw.as_bytes())
        .map_err(|e| format!("x-weedit-path is not base64: {e}"))?;
    String::from_utf8(bytes).map_err(|e| format!("x-weedit-path is not utf-8: {e}"))
}

/// Streamed SHA-256 of a file, hex-encoded. Reads in 1 MiB blocks so hashing a
/// multi-GB VOD doesn't load it all into memory.
#[tauri::command]
async fn hash_file(path: String) -> Result<String, String> {
    run_blocking("hash_file", move || {
        use sha2::{Digest, Sha256};
        use std::io::Read;
        let file = fs::File::open(&path).map_err(|e| format!("open failed: {e}"))?;
        let mut reader = BufReader::new(file);
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 1024 * 1024];
        loop {
            let n = reader.read(&mut buf).map_err(|e| format!("read failed: {e}"))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        Ok(format!("{:x}", hasher.finalize()))
    })
    .await
}

/// Byte length of a file (manifest size for transfers / progress).
#[tauri::command]
fn file_size(path: String) -> Result<u64, String> {
    fs::metadata(&path).map(|m| m.len()).map_err(|e| format!("stat failed: {e}"))
}

/// Read a transfer block: up to `length` bytes at `offset`, returned as a raw
/// IPC body of `[codec][payload]`. EOF yields a shorter (possibly empty)
/// payload. When `compress` is set the block is deflated, and the compressed
/// form is kept only if it saves at least 5% — below that the receiver's inflate
/// cost outweighs the bytes saved.
#[tauri::command]
async fn read_media_block(
    path: String,
    offset: u64,
    length: u32,
    compress: bool,
) -> Result<tauri::ipc::Response, String> {
    run_blocking("read_media_block", move || {
        use std::io::{Read, Seek, SeekFrom};
        let mut file = fs::File::open(&path).map_err(|e| format!("open failed: {e}"))?;
        file.seek(SeekFrom::Start(offset)).map_err(|e| format!("seek failed: {e}"))?;

        // Read straight into a buffer that already has room for the codec byte,
        // so the common (stored) path hands the bytes to the IPC layer without a
        // second copy of a multi-MB block.
        let mut buf = vec![0u8; length as usize + 1];
        buf[0] = MEDIA_CODEC_STORED;
        let mut read = 0usize;
        while read + 1 < buf.len() {
            let n = file.read(&mut buf[read + 1..]).map_err(|e| format!("read failed: {e}"))?;
            if n == 0 {
                break;
            }
            read += n;
        }
        buf.truncate(read + 1);

        if compress && read > 0 {
            use flate2::write::DeflateEncoder;
            use flate2::Compression;
            use std::io::Write;
            let mut enc = DeflateEncoder::new(Vec::with_capacity(read / 2 + 64), Compression::fast());
            enc.write_all(&buf[1..]).map_err(|e| format!("deflate failed: {e}"))?;
            let packed = enc.finish().map_err(|e| format!("deflate failed: {e}"))?;
            if packed.len() + packed.len() / 20 < read {
                let mut out = Vec::with_capacity(packed.len() + 1);
                out.push(MEDIA_CODEC_DEFLATE);
                out.extend_from_slice(&packed);
                return Ok(tauri::ipc::Response::new(out));
            }
        }

        Ok(tauri::ipc::Response::new(buf))
    })
    .await
}

/// Delete a file if it exists (no error when already absent). Used to clear a
/// stale partial transfer before re-fetching.
#[tauri::command]
fn remove_file(path: String) -> Result<(), String> {
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("remove failed: {e}")),
    }
}

/// Write a small text file (the segmented export's ffmpeg concat list).
#[tauri::command]
fn write_text_file(path: String, contents: String) -> Result<(), String> {
    fs::write(&path, contents).map_err(|e| format!("write failed: {e}"))
}

/// Rename / move a file (atomic finalize of a completed `.part` transfer).
#[tauri::command]
fn rename_path(from: String, to: String) -> Result<(), String> {
    if let Some(parent) = Path::new(&to).parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
    }
    fs::rename(&from, &to).map_err(|e| format!("rename failed: {e}"))
}

/// Append a received transfer block to a file (creating it + parent dirs on
/// first write), inflating it first when the sender compressed it.
///
/// The block arrives as a raw IPC body of `[codec][payload]` with the
/// destination path in the `x-weedit-path` header, and returns the number of
/// file bytes written so the receiver tracks progress from what actually landed
/// on disk rather than from what the sender claimed.
///
/// `command(async)` rather than `async fn` because a raw `Request` borrows from
/// the invoke message; this still runs off the UI thread, so a multi-MB write
/// never janks the editor.
#[tauri::command(async)]
fn append_media_block(request: tauri::ipc::Request<'_>) -> Result<u64, String> {
    use std::borrow::Cow;
    use std::io::Write;

    let path = decode_header_path(&request)?;
    let body = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.as_slice(),
        tauri::ipc::InvokeBody::Json(_) => return Err("expected a raw block body".into()),
    };
    let (&codec, payload) = body.split_first().ok_or("empty block")?;
    let bytes: Cow<'_, [u8]> = match codec {
        MEDIA_CODEC_STORED => Cow::Borrowed(payload),
        MEDIA_CODEC_DEFLATE => {
            let mut out = Vec::with_capacity(payload.len() * 4);
            flate2::read::DeflateDecoder::new(payload)
                .read_to_end(&mut out)
                .map_err(|e| format!("inflate failed: {e}"))?;
            Cow::Owned(out)
        }
        other => return Err(format!("unknown block codec {other}")),
    };

    if let Some(parent) = Path::new(&path).parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
    }
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("open failed: {e}"))?;
    file.write_all(&bytes).map_err(|e| format!("write failed: {e}"))?;
    Ok(bytes.len() as u64)
}

#[derive(serde::Serialize)]
struct DirEntry {
    name: String,
    path: String,
    is_directory: bool,
    size_bytes: Option<u64>,
    modified: Option<u64>,
}

#[tauri::command]
async fn list_directory(path: String) -> Result<Vec<DirEntry>, String> {
    run_blocking("list_directory", move || list_directory_blocking(path)).await
}

fn list_directory_blocking(path: String) -> Result<Vec<DirEntry>, String> {
    let read = fs::read_dir(&path).map_err(|e| format!("Failed to read {path}: {e}"))?;
    let mut out = Vec::new();
    for entry in read {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let metadata = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            // Skip dotfiles — keep the list focused on user content.
            continue;
        }
        let entry_path = entry.path().to_string_lossy().to_string();
        let modified = metadata
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64);
        let is_directory = metadata.is_dir();
        out.push(DirEntry {
            name,
            path: entry_path,
            is_directory,
            size_bytes: if metadata.is_file() {
                Some(metadata.len())
            } else {
                None
            },
            modified,
        });
    }
    // Directories first, then alphabetical (case-insensitive).
    out.sort_by(|a, b| match (a.is_directory, b.is_directory) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
    Ok(out)
}

/// Authenticates a Windows SMB share via `net use`. The password is passed on
/// the command line, which on Windows is per-process — fine for a local user
/// app but not great for shared / multi-user machines.
#[tauri::command]
async fn smb_authenticate(
    target: String,
    username: Option<String>,
    password: Option<String>,
) -> Result<(), String> {
    run_blocking("smb_authenticate", move || {
        smb_authenticate_blocking(target, username, password)
    })
    .await
}

fn smb_authenticate_blocking(
    target: String,
    username: Option<String>,
    password: Option<String>,
) -> Result<(), String> {
    let mut cmd = command("net");
    cmd.arg("use").arg(&target);
    if let Some(pw) = &password {
        cmd.arg(pw);
    }
    if let Some(user) = &username {
        cmd.arg(format!("/user:{user}"));
    }
    cmd.arg("/persistent:no");
    let output = cmd
        .output()
        .map_err(|e| format!("Failed to run `net use`: {e}"))?;
    if !output.status.success() {
        // net writes its English messages to stdout, not stderr.
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        let msg = if !stdout.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            stderr.trim().to_string()
        };
        // System error 1219 = "Multiple connections to a server..." — already
        // connected with different creds. Treat as success.
        if msg.contains("1219") {
            return Ok(());
        }
        return Err(msg);
    }
    Ok(())
}

// ── ffmpeg / ffprobe (used by the importer for multi-track audio extraction) ──

/// Resolves an ffmpeg-family binary (ffmpeg or ffprobe). Tries (in order):
/// 1. A user-configured custom path — if it points at the requested binary,
///    use it; otherwise check the same directory for the requested binary
///    (so picking ffmpeg.exe also locates ffprobe.exe next to it).
/// 2. PATH
/// 3. Known winget install locations on Windows
fn find_ffmpeg_binary(name: &str, custom: Option<&str>) -> Option<String> {
    // 1. User-configured custom path wins so an end user can override the
    // bundled binary if they want a newer build.
    if let Some(p) = custom {
        let trimmed = p.trim();
        if !trimmed.is_empty() {
            let pp = Path::new(trimmed);
            let matches_name = pp
                .file_stem()
                .map(|s| s.to_string_lossy().eq_ignore_ascii_case(name))
                .unwrap_or(false);
            if matches_name && pp.is_file() {
                return Some(trimmed.to_string());
            }
            if let Some(parent) = pp.parent() {
                let candidate = parent.join(format!("{name}.exe"));
                if candidate.is_file() {
                    return Some(candidate.to_string_lossy().to_string());
                }
            }
        }
    }

    // 2. Bundled binary (shipped with the installer via bundle.resources).
    if let Ok(guard) = BUNDLED_FFMPEG_DIR.lock() {
        if let Some(dir) = guard.as_ref() {
            let candidate = dir.join(format!("{name}.exe"));
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().to_string());
            }
        }
    }

    if command(name).arg("-version").output().is_ok() {
        return Some(name.to_string());
    }
    // macOS apps launched from Finder get a minimal PATH that misses Homebrew
    // (and Linux desktop launchers can miss /usr/local), so check the usual
    // install locations directly.
    if let Some(found) = unix_tool_candidates(name) {
        return Some(found);
    }
    if let Ok(local_appdata) = std::env::var("LOCALAPPDATA") {
        let candidates = [
            format!("{local_appdata}\\Microsoft\\WinGet\\Links\\{name}.exe"),
            format!("{local_appdata}\\Microsoft\\WindowsApps\\{name}.exe"),
            format!("C:\\ffmpeg\\bin\\{name}.exe"),
            format!("C:\\Program Files\\ffmpeg\\bin\\{name}.exe"),
        ];
        for c in &candidates {
            if Path::new(c).is_file() {
                return Some(c.clone());
            }
        }
        let packages = PathBuf::from(format!("{local_appdata}\\Microsoft\\WinGet\\Packages"));
        if let Ok(entries) = fs::read_dir(&packages) {
            for entry in entries.flatten() {
                let dir_name = entry.file_name().to_string_lossy().to_lowercase();
                if dir_name.contains("ffmpeg") {
                    if let Some(found) = find_in_dir(&entry.path(), &format!("{name}.exe")) {
                        return Some(found);
                    }
                }
            }
        }
    }
    None
}

const FFMPEG_INSTALL_HINT: &str = "ffmpeg not found. Install via `winget install ffmpeg` and restart WeEdit, or use the Locate button to point WeEdit at ffmpeg.exe.";

/// Actually tries to encode one tiny frame with h264_nvenc (or the NVENC
/// `encoder` asked for), rather than just
/// checking `ffmpeg -encoders` for the name. Listing encoders only tells us
/// ffmpeg was *built* with NVENC support — it says nothing about whether this
/// machine has an NVIDIA GPU/driver new enough to run it. That distinction
/// matters: without it, WeEdit defaulted every export (every preset, and
/// Custom) to h264_nvenc, so on any machine without working NVENC every
/// single export failed identically no matter what the user picked.
#[tauri::command]
async fn ffmpeg_nvenc_available(
    custom_path: Option<String>,
    encoder: Option<String>,
) -> Result<bool, String> {
    run_blocking("ffmpeg_nvenc_available", move || {
        let encoder = encoder.as_deref().unwrap_or("h264_nvenc");
        let bin = match find_ffmpeg_binary("ffmpeg", custom_path.as_deref()) {
            Some(b) => b,
            None => return Ok(false),
        };
        let output = command(&bin)
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                // NVENC rejects tiny frames ("Frame Dimension less than the
                // minimum supported value" on e.g. RTX 50-series), so a 64x64
                // probe reported working GPUs as unavailable.
                "nullsrc=s=256x256:d=0.1",
                "-frames:v",
                "1",
                "-pix_fmt",
                "yuv420p",
                "-c:v",
                encoder,
                "-f",
                "null",
                "-",
            ])
            .output()
            .map_err(|e| format!("Failed to run ffmpeg: {e}"))?;
        Ok(output.status.success())
    })
    .await
}

#[tauri::command]
async fn ffmpeg_check(custom_path: Option<String>) -> Result<String, String> {
    run_blocking("ffmpeg_check", move || {
        let bin = find_ffmpeg_binary("ffmpeg", custom_path.as_deref())
            .ok_or_else(|| FFMPEG_INSTALL_HINT.to_string())?;
        let output = command(&bin)
            .arg("-version")
            .output()
            .map_err(|e| format!("Found ffmpeg at {bin} but couldn't run it: {e}"))?;
        if !output.status.success() {
            return Err(format!("ffmpeg at {bin} returned non-zero exit"));
        }
        // ffmpeg -version's first line is "ffmpeg version <ver> ...".
        let first = String::from_utf8_lossy(&output.stdout)
            .lines()
            .next()
            .unwrap_or("")
            .to_string();
        Ok(format!("{first} ({bin})"))
    })
    .await
}

/// `name` in the standard non-Windows install locations (Homebrew on Apple
/// Silicon and Intel, /usr/local, /usr/bin, Linuxbrew).
fn unix_tool_candidates(name: &str) -> Option<String> {
    if cfg!(windows) {
        return None;
    }
    for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/home/linuxbrew/.linuxbrew/bin"] {
        let p = Path::new(dir).join(name);
        if p.is_file() {
            return Some(p.to_string_lossy().to_string());
        }
    }
    None
}

fn find_in_dir(dir: &Path, target_name: &str) -> Option<String> {
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file()
            && path.file_name().and_then(|n| n.to_str()) == Some(target_name)
        {
            return Some(path.to_string_lossy().to_string());
        }
        if path.is_dir() {
            if let Some(found) = find_in_dir(&path, target_name) {
                return Some(found);
            }
        }
    }
    None
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AudioStreamInfo {
    index: usize,
    codec: Option<String>,
    language: Option<String>,
    title: Option<String>,
    /// MP4/MOV `hdlr` name. OBS (and most recorders writing MP4/MOV) store the
    /// per-track names the user set ("Mic", "Game"...) here rather than in
    /// `title`, so it's the main source for naming audio tracks.
    handler_name: Option<String>,
    channels: Option<u32>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ProbeResult {
    audio_streams: Vec<AudioStreamInfo>,
    chapters: Vec<ChapterInfo>,
}

/// A named point in a media file. OBS saves the markers set while recording as
/// chapters (Hybrid MP4/MOV).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ChapterInfo {
    sec: f64,
    title: Option<String>,
}

/// Probes a video file with ffprobe and returns its audio streams and chapters.
/// Empty list = "ffprobe not available" (the caller can fall back to the
/// HTML5-element probe path and assume single mixed audio).
#[tauri::command]
async fn ffprobe_audio_streams(
    path: String,
    custom_path: Option<String>,
) -> Result<ProbeResult, String> {
    run_blocking("ffprobe_audio_streams", move || {
        ffprobe_audio_streams_blocking(path, custom_path)
    })
    .await
}

fn ffprobe_audio_streams_blocking(
    path: String,
    custom_path: Option<String>,
) -> Result<ProbeResult, String> {
    let bin = find_ffmpeg_binary("ffprobe", custom_path.as_deref())
        .ok_or_else(|| FFMPEG_INSTALL_HINT.to_string())?;

    let output = command(&bin)
        .args([
            "-v", "error",
            "-show_streams",
            "-select_streams", "a",
            "-show_chapters",
            "-of", "json",
            &path,
        ])
        .output()
        .map_err(|e| format!("Failed to run ffprobe: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("ffprobe failed: {}", stderr.trim()));
    }

    #[derive(serde::Deserialize)]
    struct FfprobeStream {
        // ffprobe always emits `index` — keep it parsed so our deserializer
        // doesn't choke on the field; we just don't need it ourselves.
        #[allow(dead_code)]
        index: usize,
        codec_name: Option<String>,
        channels: Option<u32>,
        tags: Option<FfprobeTags>,
    }
    #[derive(serde::Deserialize)]
    struct FfprobeTags {
        language: Option<String>,
        title: Option<String>,
        #[serde(rename = "LANGUAGE")]
        language_upper: Option<String>,
        #[serde(rename = "TITLE")]
        title_upper: Option<String>,
        handler_name: Option<String>,
        #[serde(rename = "HANDLER_NAME")]
        handler_name_upper: Option<String>,
    }
    #[derive(serde::Deserialize)]
    struct FfprobeChapter {
        start_time: Option<String>,
        tags: Option<FfprobeTags>,
    }
    #[derive(serde::Deserialize)]
    struct FfprobeOutput {
        streams: Vec<FfprobeStream>,
        #[serde(default)]
        chapters: Vec<FfprobeChapter>,
    }

    let parsed: FfprobeOutput = serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("ffprobe JSON parse error: {e}"))?;

    let audio_streams: Vec<AudioStreamInfo> = parsed
        .streams
        .into_iter()
        .enumerate()
        .map(|(audio_index, s)| AudioStreamInfo {
            // `audio_index` is the index AMONG audio streams (0, 1, 2…), which
            // is what `-map 0:a:N` accepts. We also keep ffprobe's global stream
            // index in `codec`/etc. lookups, but the audio-relative index is
            // what callers actually need.
            index: audio_index,
            codec: s.codec_name,
            channels: s.channels,
            language: s
                .tags
                .as_ref()
                .and_then(|t| t.language.clone().or_else(|| t.language_upper.clone())),
            title: s
                .tags
                .as_ref()
                .and_then(|t| t.title.clone().or_else(|| t.title_upper.clone())),
            handler_name: s
                .tags
                .as_ref()
                .and_then(|t| t.handler_name.clone().or_else(|| t.handler_name_upper.clone())),
        })
        .collect();

    let chapters = parsed
        .chapters
        .into_iter()
        .filter_map(|c| {
            Some(ChapterInfo {
                sec: c.start_time?.parse().ok()?,
                title: c.tags.and_then(|t| t.title.or(t.title_upper)),
            })
        })
        .collect();

    Ok(ProbeResult { audio_streams, chapters })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ExtractedTrack {
    index: usize,
    filepath: String,
}

/// Extracts each audio stream of `source_path` into its own file under
/// `output_dir`, with `-c copy` (no re-encode — fast and lossless). The output
/// filename pattern is `track-<i>.m4a`. Returns the list of {index, filepath}.
///
/// Only call when ffprobe reported >1 audio stream — for single-audio videos
/// the muxed audio in the original file is what we want.
#[tauri::command]
async fn ffmpeg_extract_audio_tracks(
    source_path: String,
    output_dir: String,
    track_count: usize,
    custom_path: Option<String>,
) -> Result<Vec<ExtractedTrack>, String> {
    run_blocking("ffmpeg_extract_audio_tracks", move || {
        ffmpeg_extract_audio_tracks_blocking(source_path, output_dir, track_count, custom_path)
    })
    .await
}

fn ffmpeg_extract_audio_tracks_blocking(
    source_path: String,
    output_dir: String,
    track_count: usize,
    custom_path: Option<String>,
) -> Result<Vec<ExtractedTrack>, String> {
    let bin = find_ffmpeg_binary("ffmpeg", custom_path.as_deref())
        .ok_or_else(|| FFMPEG_INSTALL_HINT.to_string())?;

    fs::create_dir_all(&output_dir).map_err(|e| format!("mkdir failed: {e}"))?;

    let run = |i: usize, out_path: &str, codec_args: &[&str]| -> Result<bool, String> {
        let map = format!("0:a:{i}");
        let mut args: Vec<&str> = vec![
            "-y", // overwrite
            "-hide_banner",
            "-loglevel", "error",
            "-i", &source_path,
            "-map", &map,
        ];
        args.extend_from_slice(codec_args);
        args.push(out_path);
        let output = command(&bin)
            .args(&args)
            .output()
            .map_err(|e| format!("Failed to run ffmpeg: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            eprintln!("ffmpeg extract track {i} ({codec_args:?}) failed: {}", stderr.trim());
        }
        Ok(output.status.success())
    };

    let mut results = Vec::with_capacity(track_count);
    for i in 0..track_count {
        let out_path = format!("{output_dir}/track-{i}.m4a");
        // Stream copy is lossless and fast, but `.m4a` can't hold every codec
        // (PCM, FLAC-in-MKV, Vorbis…). When the copy fails, transcode that one
        // stream to AAC instead of giving up — previously a single failing
        // stream aborted extraction and the clip lost its per-track controls.
        let ok = run(i, &out_path, &["-c", "copy"])?
            || run(i, &out_path, &["-c:a", "aac", "-b:a", "192k"])?;
        // Keep going on failure so the remaining streams still get extracted;
        // an empty filepath marks the stream as unavailable to callers.
        let filepath = if ok { out_path } else { String::new() };
        results.push(ExtractedTrack { index: i, filepath });
    }
    if results.iter().all(|t| t.filepath.is_empty()) {
        return Err("ffmpeg failed to extract any audio track".to_string());
    }
    Ok(results)
}

// ── ffmpeg waveform peaks (used by the timeline's audio-clip waveform) ──

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct WaveformPeaks {
    peaks: Vec<f32>,
    buckets_per_sec: f64,
}

/// Computes peak-amplitude waveform data for `source_path` by decoding through
/// ffmpeg instead of the browser's `decodeAudioData`.
///
/// Why this exists (see #20): the timeline waveform used to be decoded
/// client-side via Web Audio's `decodeAudioData`. That decode path doesn't
/// always trim a container's leading encoder-delay/priming samples (notably
/// AAC) the same way ffmpeg and `<video>`/`<audio>` element playback do — so
/// the decoded PCM buffer effectively started slightly later than what's
/// actually heard during playback. Visually that shows up exactly as
/// reported: the waveform's peaks for the start of speech are pushed later
/// than where the audio is actually heard, so a word's onset shows no bars
/// until partway through it. Decoding through ffmpeg here uses the same
/// demux/decode pipeline already trusted for export (which is what users
/// actually watch/hear), so the waveform now lines up with real playback.
#[tauri::command]
async fn ffmpeg_waveform_peaks(
    source_path: String,
    target_buckets_per_sec: f64,
    custom_path: Option<String>,
) -> Result<WaveformPeaks, String> {
    run_blocking("ffmpeg_waveform_peaks", move || {
        ffmpeg_waveform_peaks_blocking(source_path, target_buckets_per_sec, custom_path)
    })
    .await
}

fn ffmpeg_waveform_peaks_blocking(
    source_path: String,
    target_buckets_per_sec: f64,
    custom_path: Option<String>,
) -> Result<WaveformPeaks, String> {
    let bin = find_ffmpeg_binary("ffmpeg", custom_path.as_deref())
        .ok_or_else(|| FFMPEG_INSTALL_HINT.to_string())?;

    // Decode to mono 16-bit PCM at a low fixed sample rate — plenty of
    // resolution for peak/envelope visualization, and far lighter than the
    // full-quality stereo float PCM the old client-side decode pulled into
    // memory (which is what forced the duration caps in waveform.ts).
    const DECODE_RATE: u32 = 8000;
    let target = if target_buckets_per_sec.is_finite() && target_buckets_per_sec > 0.0 {
        target_buckets_per_sec
    } else {
        50.0
    };
    let samples_per_bucket = ((DECODE_RATE as f64) / target).round().max(1.0) as usize;
    let actual_buckets_per_sec = DECODE_RATE as f64 / samples_per_bucket as f64;

    let mut child = command(&bin)
        .args([
            "-hide_banner",
            "-loglevel", "error",
            "-i", &source_path,
            "-vn",
            "-map", "0:a:0?",
            "-ac", "1",
            "-ar", &DECODE_RATE.to_string(),
            "-f", "s16le",
            "pipe:1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to run ffmpeg: {e}"))?;

    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture ffmpeg stdout".to_string())?;
    let mut raw = Vec::new();
    stdout
        .read_to_end(&mut raw)
        .map_err(|e| format!("Failed to read ffmpeg output: {e}"))?;

    let mut stderr_buf = String::new();
    if let Some(mut se) = child.stderr.take() {
        let _ = se.read_to_string(&mut stderr_buf);
    }
    let status = child
        .wait()
        .map_err(|e| format!("ffmpeg wait failed: {e}"))?;
    if !status.success() {
        return Err(format!("ffmpeg decode failed: {}", stderr_buf.trim()));
    }

    let sample_count = raw.len() / 2;
    let bucket_count = if sample_count == 0 {
        1
    } else {
        (sample_count + samples_per_bucket - 1) / samples_per_bucket
    };
    let mut peaks = vec![0f32; bucket_count];
    for (b, slot) in peaks.iter_mut().enumerate() {
        let start = b * samples_per_bucket;
        let end = ((b + 1) * samples_per_bucket).min(sample_count);
        let mut peak: f32 = 0.0;
        let mut i = start;
        while i < end {
            let off = i * 2;
            let sample = i16::from_le_bytes([raw[off], raw[off + 1]]);
            let v = (sample as f32 / 32768.0).abs();
            if v > peak {
                peak = v;
            }
            i += 1;
        }
        *slot = peak;
    }

    Ok(WaveformPeaks { peaks, buckets_per_sec: actual_buckets_per_sec })
}

// ── Silence detection (Remove silence) ──

/// Silent stretches in `[start_sec, start_sec + duration_sec)` of a file's first
/// audio stream, as `[start, end]` pairs in seconds relative to `start_sec`.
/// Uses ffmpeg's `silencedetect`: anything quieter than `noise_db` (e.g. -35)
/// for at least `min_silence_sec` counts.
#[tauri::command]
async fn ffmpeg_detect_silence(
    source_path: String,
    start_sec: f64,
    duration_sec: f64,
    noise_db: f64,
    min_silence_sec: f64,
    custom_path: Option<String>,
) -> Result<Vec<[f64; 2]>, String> {
    run_blocking("ffmpeg_detect_silence", move || {
        let bin = find_ffmpeg_binary("ffmpeg", custom_path.as_deref())
            .ok_or_else(|| FFMPEG_INSTALL_HINT.to_string())?;
        let filter = format!(
            "silencedetect=noise={:.1}dB:d={:.3}",
            noise_db.clamp(-90.0, -5.0),
            min_silence_sec.clamp(0.05, 30.0)
        );
        let output = command(&bin)
            .args([
                "-hide_banner",
                "-nostats",
                "-ss", &format!("{:.3}", start_sec.max(0.0)),
                "-t", &format!("{:.3}", duration_sec.max(0.0)),
                "-i", &source_path,
                "-vn",
                "-map", "0:a:0?",
                "-af", &filter,
                "-f", "null",
                "-",
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("Failed to run ffmpeg: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("ffmpeg silencedetect failed: {}", stderr.trim()));
        }
        // silencedetect logs "silence_start: 12.34" / "silence_end: 15.6 | ...".
        let log = String::from_utf8_lossy(&output.stderr);
        let num_after = |line: &str, key: &str| -> Option<f64> {
            let rest = &line[line.find(key)? + key.len()..];
            rest.trim().split(|c: char| c.is_whitespace() || c == '|').next()?.parse().ok()
        };
        let mut ranges = Vec::new();
        let mut open: Option<f64> = None;
        for line in log.lines() {
            if let Some(t) = num_after(line, "silence_start:") {
                open = Some(t.max(0.0));
            } else if let Some(t) = num_after(line, "silence_end:") {
                if let Some(s) = open.take() {
                    ranges.push([s, t]);
                }
            }
        }
        // Silence running to the end of the range never logs an end.
        if let Some(s) = open {
            ranges.push([s, duration_sec]);
        }
        Ok(ranges)
    })
    .await
}

/// Windows: look for `exe` in the PATH as it is *now* in the registry (user +
/// machine), plus a few usual install folders. A process keeps the PATH it was
/// started with, so a tool installed while WeEdit (or whatever launched it) was
/// already running would otherwise stay invisible until a reboot.
#[cfg(windows)]
fn find_windows_tool(exe: &str, extra_dirs: &[&str]) -> Option<String> {
    fn reg_path(key: &str) -> String {
        command("reg")
            .args(["query", key, "/v", "Path"])
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
            .and_then(|s| {
                s.lines()
                    .find(|l| l.trim_start().starts_with("Path"))
                    .and_then(|l| l.split("REG_").nth(1))
                    .and_then(|rest| rest.split_once("    ").map(|(_, v)| v.trim().to_string()))
            })
            .unwrap_or_default()
    }
    fn expand(s: &str) -> String {
        let mut out = s.to_string();
        for var in ["USERPROFILE", "LOCALAPPDATA", "APPDATA", "SystemRoot", "ProgramFiles", "ProgramData"] {
            if let Ok(v) = std::env::var(var) {
                out = out.replace(&format!("%{var}%"), &v);
            }
        }
        out
    }
    let local = std::env::var("LOCALAPPDATA").unwrap_or_default();
    let mut dirs: Vec<String> = extra_dirs
        .iter()
        .map(|d| d.replace("%LOCALAPPDATA%", &local))
        .collect();
    let fresh = format!(
        "{};{}",
        reg_path(r"HKCU\Environment"),
        reg_path(r"HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment")
    );
    dirs.extend(fresh.split(';').map(|d| expand(d.trim())).filter(|d| !d.is_empty()));
    dirs.into_iter()
        .map(|d| Path::new(&d).join(exe))
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().to_string())
}

// ── Desktop notifications (#62) ──

/// Show a system notification. It's silent on purpose: the frontend plays the
/// sound the user picked in Settings, so there is never a double chime.
#[tauri::command]
fn os_notify(app: tauri::AppHandle, title: String, body: String) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| e.to_string())
}

// ── Auto-captions (whisper.cpp) ──

/// whisper.cpp's CLI: a configured path, else the usual names on PATH.
fn find_whisper_binary(custom: Option<&str>) -> Option<String> {
    if let Some(p) = custom.filter(|p| !p.is_empty()) {
        if Path::new(p).is_file() {
            return Some(p.to_string());
        }
    }
    for name in ["whisper-cli", "whisper-cpp", "whisper"] {
        if command(name).arg("--help").output().is_ok() {
            return Some(name.to_string());
        }
        if let Some(found) = unix_tool_candidates(name) {
            return Some(found);
        }
    }
    #[cfg(windows)]
    for exe in ["whisper-cli.exe", "whisper.exe"] {
        if let Some(found) = find_windows_tool(
            exe,
            &[r"%LOCALAPPDATA%\Programs\whisper\Release", r"%LOCALAPPDATA%\Programs\whisper"],
        ) {
            return Some(found);
        }
    }
    None
}

#[tauri::command]
async fn whisper_check(whisper_path: Option<String>) -> Result<Option<String>, String> {
    run_blocking("whisper_check", move || Ok(find_whisper_binary(whisper_path.as_deref()))).await
}

/// Transcribe `[start_sec, start_sec + duration_sec)` of a file's audio with
/// whisper.cpp and return its JSON output (segments with millisecond offsets
/// relative to `start_sec`). ffmpeg first resamples to the 16 kHz mono WAV
/// whisper expects; both temp files are removed afterwards.
#[tauri::command]
async fn whisper_transcribe(
    source_path: String,
    start_sec: f64,
    duration_sec: f64,
    model_path: String,
    language: String,
    whisper_path: Option<String>,
    custom_path: Option<String>,
) -> Result<String, String> {
    run_blocking("whisper_transcribe", move || {
        let ffmpeg = find_ffmpeg_binary("ffmpeg", custom_path.as_deref())
            .ok_or_else(|| FFMPEG_INSTALL_HINT.to_string())?;
        let whisper = find_whisper_binary(whisper_path.as_deref()).ok_or_else(|| {
            "whisper.cpp not found. Install it (https://github.com/ggml-org/whisper.cpp/releases) and point WeEdit at whisper-cli in Settings.".to_string()
        })?;
        if !Path::new(&model_path).is_file() {
            return Err(format!("Speech model not found at {model_path}. Download it in Settings."));
        }

        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let base = std::env::temp_dir().join(format!("weedit-captions-{stamp}"));
        let wav = base.with_extension("wav");
        let _wav_guard = TempFile(wav.clone());
        let json_path = PathBuf::from(format!("{}.json", base.to_string_lossy()));
        let _json_guard = TempFile(json_path.clone());

        let out = command(&ffmpeg)
            .args([
                "-hide_banner", "-loglevel", "error", "-y",
                "-ss", &format!("{:.3}", start_sec.max(0.0)),
                "-t", &format!("{:.3}", duration_sec.max(0.0)),
                "-i", &source_path,
                "-vn", "-map", "0:a:0?",
                "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
            ])
            .arg(&wav)
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("Failed to run ffmpeg: {e}"))?;
        if !out.status.success() {
            return Err(format!("ffmpeg audio extract failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }

        let lang = if language.trim().is_empty() { "auto".to_string() } else { language };
        let out = command(&whisper)
            .args(["-m", &model_path, "-l", &lang, "-oj", "-ml", "42", "-sow", "-np"])
            .arg("-f")
            .arg(&wav)
            .arg("-of")
            .arg(&base)
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("Failed to run whisper: {e}"))?;
        if !out.status.success() {
            return Err(format!("whisper failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
        fs::read_to_string(&json_path).map_err(|e| format!("whisper produced no output: {e}"))
    })
    .await
}

// ── Twitch chat (TwitchDownloaderCLI) ──
//
// Chat replay overlays and chat-activity highlights come from a VOD's chat log.
// TwitchDownloaderCLI (github.com/lay295/TwitchDownloader) downloads the log
// and can render it to a video; WeEdit only drives it.

fn find_twitch_downloader(custom: Option<&str>) -> Option<String> {
    if let Some(p) = custom.map(str::trim).filter(|p| !p.is_empty()) {
        if Path::new(p).is_file() {
            return Some(p.to_string());
        }
    }
    for name in ["TwitchDownloaderCLI", "twitchdownloadercli"] {
        if command(name).arg("--help").output().is_ok() {
            return Some(name.to_string());
        }
    }
    if let Ok(local_appdata) = std::env::var("LOCALAPPDATA") {
        let c = format!(r"{local_appdata}\Microsoft\WinGet\Links\TwitchDownloaderCLI.exe");
        if Path::new(&c).is_file() {
            return Some(c);
        }
    }
    #[cfg(windows)]
    if let Some(found) = find_windows_tool(
        "TwitchDownloaderCLI.exe",
        &[r"%LOCALAPPDATA%\Programs\TwitchDownloaderCLI"],
    ) {
        return Some(found);
    }
    None
}

const TWITCH_DL_HINT: &str = "TwitchDownloaderCLI not found. Download it from https://github.com/lay295/TwitchDownloader/releases and point WeEdit at it in Settings.";

#[tauri::command]
async fn twitch_downloader_check(custom_path: Option<String>) -> Result<Option<String>, String> {
    run_blocking("twitch_downloader_check", move || Ok(find_twitch_downloader(custom_path.as_deref()))).await
}

fn run_twitch_downloader(bin: &str, args: &[String]) -> Result<(), String> {
    let out = command(bin)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Failed to run TwitchDownloaderCLI: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let mut msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if msg.is_empty() {
        msg = String::from_utf8_lossy(&out.stdout).trim().to_string();
    }
    // The useful part of its log is at the end.
    let tail: String = msg.chars().skip(msg.chars().count().saturating_sub(800)).collect();
    Err(format!("TwitchDownloaderCLI failed: {tail}"))
}

/// Download the chat of `vod_id` between `begin_sec` and `end_sec` (VOD time)
/// to `output_path` (JSON, emotes embedded so it can be rendered offline).
#[tauri::command]
async fn twitch_chat_download(
    vod_id: String,
    begin_sec: f64,
    end_sec: f64,
    output_path: String,
    custom_path: Option<String>,
) -> Result<(), String> {
    run_blocking("twitch_chat_download", move || {
        let bin = find_twitch_downloader(custom_path.as_deref()).ok_or_else(|| TWITCH_DL_HINT.to_string())?;
        if !vod_id.chars().all(|c| c.is_ascii_digit()) || vod_id.is_empty() {
            return Err("That doesn't look like a Twitch VOD id (digits only).".into());
        }
        if let Some(parent) = Path::new(&output_path).parent() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
        }
        let _ = fs::remove_file(&output_path);
        let args: Vec<String> = vec![
            "chatdownload".into(),
            "--id".into(), vod_id,
            "-o".into(), output_path,
            "-b".into(), format!("{}", begin_sec.max(0.0).floor() as u64),
            "-e".into(), format!("{}", end_sec.max(0.0).ceil() as u64),
            "-E".into(),
        ];
        run_twitch_downloader(&bin, &args)
    })
    .await
}

/// Render a downloaded chat log to a video (`width`×`height`, dark background)
/// that can sit over the stream as a chat-replay overlay.
#[tauri::command]
async fn twitch_chat_render(
    input_path: String,
    output_path: String,
    width: u32,
    height: u32,
    custom_path: Option<String>,
    ffmpeg_custom_path: Option<String>,
) -> Result<(), String> {
    run_blocking("twitch_chat_render", move || {
        let bin = find_twitch_downloader(custom_path.as_deref()).ok_or_else(|| TWITCH_DL_HINT.to_string())?;
        let ffmpeg = find_ffmpeg_binary("ffmpeg", ffmpeg_custom_path.as_deref())
            .ok_or_else(|| FFMPEG_INSTALL_HINT.to_string())?;
        let _ = fs::remove_file(&output_path);
        let args: Vec<String> = vec![
            "chatrender".into(),
            "-i".into(), input_path,
            "-o".into(), output_path,
            "-w".into(), width.clamp(200, 1920).to_string(),
            "-h".into(), height.clamp(200, 2160).to_string(),
            "--framerate".into(), "30".into(),
            "--background-color".into(), "#111111".into(),
            "--ffmpeg-path".into(), ffmpeg,
        ];
        run_twitch_downloader(&bin, &args)
    })
    .await
}

// ── ffmpeg export (timeline → mp4 via filter_complex) ──

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ExportEvent {
    id: String,
    /// 0..1 progress (estimated from out_time / total_duration_sec)
    percent: Option<f32>,
    speed: Option<String>,
    fps: Option<String>,
    eta_sec: Option<f32>,
    out_time_sec: Option<f32>,
    log: Option<String>,
    done: bool,
    error: Option<String>,
}

/// Runs ffmpeg with the given args (caller is responsible for full args
/// including -i, -filter_complex, -map, codec, output path). We append
/// `-progress pipe:1` so we can parse a deterministic stream of key=value
/// progress updates, and emit them as `ffmpeg-progress` events.
///
/// All the blocking work (spawning ffmpeg, draining stdout/stderr, waiting on
/// the child) runs on Tauri's blocking thread pool so it doesn't freeze the
/// IPC. Cancellation is cooperative: the cancel command flips an AtomicBool
/// that this task polls every 100ms.
///
/// `background` is for work the user isn't waiting on (editing copies): it runs
/// at a lower priority and within the CPU limit from the settings.
#[tauri::command]
async fn ffmpeg_run(
    app: tauri::AppHandle,
    args: Vec<String>,
    export_id: String,
    total_duration_sec: f32,
    custom_path: Option<String>,
    background: Option<bool>,
) -> Result<(), String> {
    let background = background.unwrap_or(false);
    run_blocking("ffmpeg_run", move || {
        ffmpeg_run_blocking(app, args, export_id, total_duration_sec, custom_path, background)
    })
    .await
}

/// ffmpeg takes its filter graph on the command line, and Windows caps an
/// entire command line at 32767 characters. A timeline whose clips carry
/// keyframes compiles every animated transform field into a per-frame
/// expression, so the graph reaches tens of kilobytes on a busy project and
/// the spawn fails outright — before ffmpeg can report anything useful.
/// `-filter_complex_script` reads the identical graph from a file, so hand it
/// over once the graph is long enough to be worth the temp file.
const FILTER_COMPLEX_INLINE_LIMIT: usize = 8000;

/// Deletes its path on drop, so the temp graph file is cleaned up however the
/// export ends — success, failure, or cancellation.
struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn offload_filter_complex(args: &mut Vec<String>, export_id: &str) -> Option<PathBuf> {
    let idx = args.iter().position(|a| a == "-filter_complex")?;
    let graph = args.get(idx + 1)?.clone();
    if graph.len() <= FILTER_COMPLEX_INLINE_LIMIT {
        return None;
    }
    let path = std::env::temp_dir().join(format!("weedit-filtergraph-{export_id}.txt"));
    fs::write(&path, graph.as_bytes()).ok()?;
    args[idx] = "-filter_complex_script".to_string();
    args[idx + 1] = path.to_string_lossy().into_owned();
    Some(path)
}

fn ffmpeg_run_blocking(
    app: tauri::AppHandle,
    args: Vec<String>,
    export_id: String,
    total_duration_sec: f32,
    custom_path: Option<String>,
    background: bool,
) -> Result<(), String> {
    let bin = find_ffmpeg_binary("ffmpeg", custom_path.as_deref())
        .ok_or_else(|| FFMPEG_INSTALL_HINT.to_string())?;

    // Append progress reporting.
    let mut full_args = args.clone();
    // Held until this function returns, so the graph file outlives the ffmpeg
    // process however the export ends.
    let _filter_script = offload_filter_complex(&mut full_args, &export_id).map(TempFile);
    full_args.push("-progress".to_string());
    full_args.push("pipe:1".to_string());

    let mut cmd = command(&bin);
    #[cfg(windows)]
    if background {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
    }
    let mut child = cmd
        .args(&full_args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to spawn ffmpeg at {bin}: {e}"))?;
    let mut throttle = background.then(|| cpu_limit::Throttle::new(&child));

    let stdout = child.stdout.take().ok_or("Failed to capture stdout")?;
    let stderr = child.stderr.take().ok_or("Failed to capture stderr")?;

    // Register a cancellation flag — the cancel command flips this.
    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut flags) = FFMPEG_CANCEL_FLAGS.lock() {
        flags.insert(export_id.clone(), cancel.clone());
    }

    let id_for_stdout = export_id.clone();
    let app_for_stdout = app.clone();
    let stdout_thread = thread::spawn(move || {
        let reader = BufReader::new(stdout);
        let mut current = ProgressBuf::default();
        for line in reader.lines() {
            let Ok(line) = line else { continue };
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            if let Some((k, v)) = line.split_once('=') {
                current.set(k.trim(), v.trim());
                if k.trim() == "progress" {
                    let evt = current.to_event(&id_for_stdout, total_duration_sec, v.trim() == "end");
                    let _ = app_for_stdout.emit("ffmpeg-progress", evt);
                    current = ProgressBuf::default();
                }
            }
        }
    });

    let id_for_stderr = export_id.clone();
    let app_for_stderr = app.clone();
    let stderr_thread = thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines() {
            let Ok(line) = line else { continue };
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let _ = app_for_stderr.emit(
                "ffmpeg-progress",
                ExportEvent {
                    id: id_for_stderr.clone(),
                    percent: None,
                    speed: None,
                    fps: None,
                    eta_sec: None,
                    out_time_sec: None,
                    log: Some(line.to_string()),
                    done: false,
                    error: None,
                },
            );
        }
    });

    // Poll loop: every 100ms, check if the child has exited or if cancel was
    // requested. This keeps ownership of the Child here so cancel doesn't
    // race the waiter for it.
    let mut cancelled = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if cancel.load(Ordering::Relaxed) {
                    cancelled = true;
                    let _ = child.kill();
                    // Block until kill actually takes effect so we don't leak.
                    match child.wait() {
                        Ok(status) => break status,
                        Err(e) => return Err(format!("ffmpeg wait after kill failed: {e}")),
                    }
                }
                match throttle.as_mut() {
                    Some(t) => t.wait(&child),
                    None => thread::sleep(Duration::from_millis(100)),
                }
            }
            Err(e) => return Err(format!("ffmpeg try_wait failed: {e}")),
        }
    };

    // Drop the cancel flag — task is over.
    if let Ok(mut flags) = FFMPEG_CANCEL_FLAGS.lock() {
        flags.remove(&export_id);
    }

    let _ = stdout_thread.join();
    let _ = stderr_thread.join();

    if cancelled {
        let _ = app.emit(
            "ffmpeg-progress",
            ExportEvent {
                id: export_id.clone(),
                percent: None,
                speed: None,
                fps: None,
                eta_sec: None,
                out_time_sec: None,
                log: None,
                done: true,
                error: Some("Cancelled".to_string()),
            },
        );
        return Err("Cancelled".to_string());
    }

    if !status.success() {
        let err = format!("ffmpeg exited with status {}", status.code().unwrap_or(-1));
        let _ = app.emit(
            "ffmpeg-progress",
            ExportEvent {
                id: export_id,
                percent: None,
                speed: None,
                fps: None,
                eta_sec: None,
                out_time_sec: None,
                log: None,
                done: true,
                error: Some(err.clone()),
            },
        );
        return Err(err);
    }

    let _ = app.emit(
        "ffmpeg-progress",
        ExportEvent {
            id: export_id,
            percent: Some(1.0),
            speed: None,
            fps: None,
            eta_sec: Some(0.0),
            out_time_sec: Some(total_duration_sec),
            log: None,
            done: true,
            error: None,
        },
    );
    Ok(())
}

#[tauri::command]
fn ffmpeg_cancel(export_id: String) -> Result<(), String> {
    if let Ok(flags) = FFMPEG_CANCEL_FLAGS.lock() {
        if let Some(flag) = flags.get(&export_id) {
            flag.store(true, Ordering::Relaxed);
        }
    }
    Ok(())
}

/// Stop every ffmpeg this app started (the page driving them is gone).
pub(crate) fn cancel_all_ffmpeg() {
    if let Ok(flags) = FFMPEG_CANCEL_FLAGS.lock() {
        for flag in flags.values() {
            flag.store(true, Ordering::Relaxed);
        }
    }
}

#[derive(Default)]
struct ProgressBuf {
    out_time_ms: Option<u64>,
    fps: Option<String>,
    speed: Option<String>,
}

impl ProgressBuf {
    fn set(&mut self, key: &str, value: &str) {
        match key {
            "out_time_ms" => {
                if let Ok(n) = value.parse::<u64>() {
                    self.out_time_ms = Some(n);
                }
            }
            "fps" => self.fps = Some(value.to_string()),
            "speed" => self.speed = Some(value.to_string()),
            _ => {}
        }
    }

    fn to_event(&self, id: &str, total_dur_sec: f32, done: bool) -> ExportEvent {
        // `out_time_ms` from -progress is actually MICROseconds despite the
        // name (ffmpeg quirk). Convert accordingly.
        let out_time_sec = self.out_time_ms.map(|us| us as f32 / 1_000_000.0);
        let percent = out_time_sec.map(|t| {
            if total_dur_sec > 0.0 {
                (t / total_dur_sec).clamp(0.0, 1.0)
            } else {
                0.0
            }
        });
        let speed_num = self.speed.as_deref().and_then(parse_speed);
        let eta_sec = match (out_time_sec, speed_num) {
            (Some(t), Some(sp)) if sp > 0.01 => Some(((total_dur_sec - t).max(0.0)) / sp),
            _ => None,
        };
        ExportEvent {
            id: id.to_string(),
            percent,
            speed: self.speed.clone(),
            fps: self.fps.clone(),
            eta_sec,
            out_time_sec,
            log: None,
            done,
            error: None,
        }
    }
}

fn parse_speed(s: &str) -> Option<f32> {
    // e.g. "1.23x" or "N/A"
    let s = s.trim().trim_end_matches('x');
    s.parse::<f32>().ok()
}

// ── HTTP downloads (used by the stock panel to pull Pexels assets) ──

#[tauri::command]
async fn http_download(url: String, output_path: String) -> Result<String, String> {
    if let Some(parent) = Path::new(&output_path).parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("mkdir failed: {e}"))?;
    }

    let response = reqwest::get(&url)
        .await
        .map_err(|e| format!("HTTP error fetching {url}: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("HTTP {} for {url}", response.status()));
    }

    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("body read failed: {e}"))?;
    tokio::fs::write(&output_path, &bytes)
        .await
        .map_err(|e| format!("write failed: {e}"))?;
    Ok(output_path)
}

// ── yt-dlp integration (used by the Twitch panel to download VODs) ──

/// Resolves a yt-dlp binary to invoke. Strategy:
/// 1. User-configured custom path (from app config)
/// 2. "yt-dlp" on PATH (works if the dev process inherited the latest PATH)
/// 3. Common winget install locations on Windows
///
/// Returns the resolved path string or None if nothing is callable.
fn find_ytdlp(custom: Option<&str>) -> Option<String> {
    if let Some(p) = custom {
        let trimmed = p.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_file() {
            return Some(trimmed.to_string());
        }
    }

    if command("yt-dlp").arg("--version").output().is_ok() {
        return Some("yt-dlp".to_string());
    }

    if let Ok(local_appdata) = std::env::var("LOCALAPPDATA") {
        let direct = [
            format!("{local_appdata}\\Microsoft\\WinGet\\Links\\yt-dlp.exe"),
            format!("{local_appdata}\\Microsoft\\WindowsApps\\yt-dlp.exe"),
            "C:\\Program Files\\yt-dlp\\yt-dlp.exe".to_string(),
        ];
        for c in &direct {
            if Path::new(c).is_file() {
                return Some(c.clone());
            }
        }

        // Fallback: hunt inside %LOCALAPPDATA%\Microsoft\WinGet\Packages\yt-dlp*
        let packages = PathBuf::from(format!("{local_appdata}\\Microsoft\\WinGet\\Packages"));
        if let Ok(entries) = fs::read_dir(&packages) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_lowercase();
                if name.contains("yt-dlp") {
                    let exe = entry.path().join("yt-dlp.exe");
                    if exe.is_file() {
                        return Some(exe.to_string_lossy().to_string());
                    }
                }
            }
        }
    }

    None
}

const YTDLP_INSTALL_HINT: &str = "yt-dlp not found. Install with `winget install yt-dlp` and restart WeEdit, or use the Locate button to point WeEdit at yt-dlp.exe.";

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct YtdlpSearchResult {
    id: String,
    title: String,
    duration: Option<f32>,
    uploader: Option<String>,
}

/// Search a YouTube channel via yt-dlp's flat-playlist extractor on the
/// `@handle/search?query=...` URL. Returns video metadata only — no downloads.
/// Used by the NCS audio integration.
#[tauri::command]
async fn ytdlp_search(
    custom_path: Option<String>,
    channel_handle: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<YtdlpSearchResult>, String> {
    run_blocking("ytdlp_search", move || {
        ytdlp_search_blocking(custom_path, channel_handle, query, limit)
    })
    .await
}

fn ytdlp_search_blocking(
    custom_path: Option<String>,
    channel_handle: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<YtdlpSearchResult>, String> {
    let bin = find_ytdlp(custom_path.as_deref()).ok_or_else(|| YTDLP_INSTALL_HINT.to_string())?;
    let n = limit.unwrap_or(20).clamp(1, 50);

    let search_url = format!(
        "https://www.youtube.com/@{}/search?query={}",
        channel_handle,
        url_encode(&query),
    );

    let n_str = n.to_string();
    let args: Vec<&str> = vec![
        "--flat-playlist",
        "--skip-download",
        "--quiet",
        "--no-warnings",
        "--playlist-end",
        &n_str,
        "--print",
        "%(id)s\t%(title)s\t%(duration)s\t%(uploader)s",
        &search_url,
    ];

    let output = command(&bin)
        .args(&args)
        .output()
        .map_err(|e| format!("Failed to run yt-dlp search: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("yt-dlp search failed: {}", stderr.trim()));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let results: Vec<YtdlpSearchResult> = stdout
        .lines()
        .filter(|l| !l.is_empty())
        .filter_map(|line| {
            let parts: Vec<&str> = line.split('\t').collect();
            if parts.len() < 2 {
                return None;
            }
            let id = parts[0].to_string();
            let title = parts[1].to_string();
            let duration = parts
                .get(2)
                .and_then(|s| {
                    if s.is_empty() || *s == "NA" {
                        None
                    } else {
                        s.parse::<f32>().ok()
                    }
                });
            let uploader = parts
                .get(3)
                .map(|s| s.to_string())
                .filter(|s| !s.is_empty() && s != "NA");
            Some(YtdlpSearchResult {
                id,
                title,
                duration,
                uploader,
            })
        })
        .collect();

    Ok(results)
}

fn url_encode(s: &str) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            b' ' => out.push('+'),
            _ => {
                write!(out, "%{:02X}", b).unwrap();
            }
        }
    }
    out
}

#[tauri::command]
async fn ytdlp_check(custom_path: Option<String>) -> Result<String, String> {
    run_blocking("ytdlp_check", move || {
        let bin = find_ytdlp(custom_path.as_deref()).ok_or_else(|| YTDLP_INSTALL_HINT.to_string())?;
        let output = command(&bin)
            .arg("--version")
            .output()
            .map_err(|e| format!("Found yt-dlp at {bin} but couldn't run it: {e}"))?;
        if !output.status.success() {
            return Err(format!("yt-dlp at {bin} returned non-zero exit"));
        }
        let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
        Ok(format!("{version} ({bin})"))
    })
    .await
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DownloadEvent {
    id: String,
    percent: Option<f32>,
    speed: Option<String>,
    eta: Option<String>,
    log: Option<String>,
}

#[tauri::command]
async fn ytdlp_download(
    app: tauri::AppHandle,
    custom_path: Option<String>,
    url: String,
    output_dir: String,
    download_id: String,
    audio_only: Option<bool>,
) -> Result<String, String> {
    run_blocking("ytdlp_download", move || {
        ytdlp_download_blocking(app, custom_path, url, output_dir, download_id, audio_only)
    })
    .await
}

fn ytdlp_download_blocking(
    app: tauri::AppHandle,
    custom_path: Option<String>,
    url: String,
    output_dir: String,
    download_id: String,
    audio_only: Option<bool>,
) -> Result<String, String> {
    let bin = find_ytdlp(custom_path.as_deref()).ok_or_else(|| YTDLP_INSTALL_HINT.to_string())?;

    fs::create_dir_all(&output_dir).map_err(|e| format!("mkdir failed: {e}"))?;

    // %(title)s gets sanitized by yt-dlp; %(id)s ensures uniqueness.
    let template = format!("{output_dir}/%(title)s [%(id)s].%(ext)s");

    // Audio-only mode picks the best audio-only stream without invoking ffmpeg
    // for format conversion, so it works on machines without ffmpeg on PATH.
    let mut args: Vec<&str> = vec![
        "--newline",         // progress on \n instead of \r so we can read line-by-line
        "--no-mtime",        // don't set file mtime from server
        "--no-part",         // write directly to .mp4, no .part rename dance
        "--print", "after_move:filepath",
        "-o", &template,
    ];
    if audio_only.unwrap_or(false) {
        args.push("-f");
        args.push("bestaudio[ext=m4a]/bestaudio[ext=mp3]/bestaudio");
    }
    args.push(&url);

    let mut child = command(&bin)
        .args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to spawn yt-dlp at {bin}: {e}"))?;

    let stdout = child.stdout.take().ok_or("Failed to capture stdout")?;
    let stderr = child.stderr.take().ok_or("Failed to capture stderr")?;

    let id_out = download_id.clone();
    let app_out = app.clone();
    let stdout_thread = thread::spawn(move || -> Option<String> {
        let reader = BufReader::new(stdout);
        let mut filepath: Option<String> = None;
        for line in reader.lines() {
            let line = match line {
                Ok(l) => l,
                Err(_) => continue,
            };
            let line = line.trim();
            if line.is_empty() {
                continue;
            }

            if let Some(prog) = parse_progress(line) {
                let _ = app_out.emit(
                    "ytdlp-progress",
                    DownloadEvent {
                        id: id_out.clone(),
                        percent: Some(prog.percent),
                        speed: Some(prog.speed),
                        eta: Some(prog.eta),
                        log: None,
                    },
                );
                continue;
            }

            // After-move filepath line (from --print after_move:filepath).
            if (line.contains('\\') || line.contains('/')) && Path::new(line).is_file() {
                filepath = Some(line.to_string());
            }

            // Emit non-progress lines as logs so the UI can show what's happening.
            let _ = app_out.emit(
                "ytdlp-progress",
                DownloadEvent {
                    id: id_out.clone(),
                    percent: None,
                    speed: None,
                    eta: None,
                    log: Some(line.to_string()),
                },
            );
        }
        filepath
    });

    let id_err = download_id.clone();
    let app_err = app.clone();
    let stderr_thread = thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines() {
            let Ok(line) = line else { continue };
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let _ = app_err.emit(
                "ytdlp-progress",
                DownloadEvent {
                    id: id_err.clone(),
                    percent: None,
                    speed: None,
                    eta: None,
                    log: Some(line.to_string()),
                },
            );
        }
    });

    let status = child.wait().map_err(|e| format!("wait failed: {e}"))?;
    let filepath = stdout_thread
        .join()
        .map_err(|_| "stdout thread panicked".to_string())?;
    let _ = stderr_thread.join();

    if !status.success() {
        return Err(format!(
            "yt-dlp exited with status {}",
            status.code().unwrap_or(-1)
        ));
    }

    filepath.ok_or_else(|| "Could not determine downloaded file path".to_string())
}

struct ProgressLine {
    percent: f32,
    speed: String,
    eta: String,
}

/// Parses yt-dlp's `--newline` progress lines.
/// Example: `[download]   1.2% of    3.45GiB at  10.34MiB/s ETA 05:23`
fn parse_progress(line: &str) -> Option<ProgressLine> {
    let line = line.trim();
    if !line.starts_with("[download]") {
        return None;
    }
    let percent_pos = line.find('%')?;
    let before = &line[..percent_pos];
    let last_ws = before.rfind(char::is_whitespace)?;
    let percent: f32 = before[last_ws + 1..].parse().ok()?;

    let speed = line
        .find(" at ")
        .map(|i| {
            let rest = &line[i + 4..];
            if let Some(j) = rest.find(" ETA") {
                rest[..j].trim().to_string()
            } else {
                rest.split_whitespace()
                    .next()
                    .unwrap_or_default()
                    .to_string()
            }
        })
        .unwrap_or_default();

    let eta = line
        .find(" ETA ")
        .map(|i| line[i + 5..].trim().to_string())
        .unwrap_or_default();

    Some(ProgressLine {
        percent,
        speed,
        eta,
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();
    // Must be the first plugin: a second launch (e.g. clicking a weedit:// invite
    // link while WeEdit is open) hands its URL to this instance and exits.
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }));
    }
    builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            read_project_file,
            write_project_file,
            ensure_dir,
            path_exists,
            hash_file,
            file_size,
            read_media_block,
            append_media_block,
            remove_file,
            write_text_file,
            rename_path,
            list_directory,
            smb_authenticate,
            ytdlp_check,
            ytdlp_download,
            ytdlp_search,
            http_download,
            ffprobe_audio_streams,
            ffmpeg_extract_audio_tracks,
            ffmpeg_waveform_peaks,
            ffmpeg_check,
            ffmpeg_nvenc_available,
            ffmpeg_run,
            ffmpeg_cancel,
            cpu_limit::set_background_cpu_limit,
            ffmpeg_detect_silence,
            whisper_check,
            whisper_transcribe,
            twitch_downloader_check,
            twitch_chat_download,
            twitch_chat_render,
            os_notify,
            recovery::ui_alive,
            recovery::take_recovery,
        ])
        .setup(|app| {
            // Locate bundled ffmpeg / ffprobe (shipped via bundle.resources).
            // On a packaged build, resource_dir() points at the installer's
            // resources dir; on dev it points at src-tauri so the same files
            // work locally if you've run `npm run fetch-binaries`.
            if let Ok(resource_dir) = app.path().resource_dir() {
                let bundled = resource_dir.join("binaries");
                if bundled.is_dir() {
                    if let Ok(mut guard) = BUNDLED_FFMPEG_DIR.lock() {
                        *guard = Some(bundled);
                    }
                }
            }

            // Register weedit:// with the OS at runtime too. Installers register
            // it already; this covers the AppImage and dev builds. Best effort.
            #[cfg(any(windows, target_os = "linux"))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                if let Err(err) = app.deep_link().register_all() {
                    eprintln!("deep link registration failed: {err}");
                }
            }

            recovery::init(app.handle());

            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
