import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { appLocalDataDir } from "@tauri-apps/api/path";
import { useEffect } from "react";
import { create } from "zustand";
import { ffmpegCancel, ffmpegRun, type FfmpegExportProgress } from "@/lib/ffmpeg";
import { isTauri } from "@/lib/platform";
import { useEditor } from "@/state/editor";
import { usePrefs } from "@/state/prefs";
import type { MediaItem } from "@/types";

// Editing copies ("proxies") of big local videos.
//
// Scrubbing and playing a multi-GB 1080p60/4K recording straight off disk makes
// the preview stutter. A 720p H.264 copy with a short keyframe interval decodes
// cheaply and seeks fast, so the preview plays that instead; export always uses
// the original (`src`). The same encoder settings make the "preview copies" sent
// to collaborators, and collaboration reuses an existing local proxy instead of
// encoding again.

/**
 * ffmpeg args for an editing copy: 720p H.264 with a bitrate cap, every audio
 * stream kept (OBS records several and the editor exposes each), a 2-second-ish
 * GOP so scrubbing stays snappy, and the index up front so it plays at once.
 */
export function proxyArgs(src: string, out: string): string[] {
  return [
    "-y",
    "-hide_banner",
    "-i", src,
    "-map", "0:v:0",
    "-map", "0:a?",
    "-sn",
    "-dn",
    "-vf", "scale=-2:min(720\\,ih)",
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-crf", "26",
    "-maxrate", "3M",
    "-bufsize", "6M",
    "-g", "60",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-b:a", "128k",
    "-movflags", "+faststart",
    out,
  ];
}

/**
 * ffmpeg args for a copy that's only made to be sent to a collaborator: the same
 * picture as AV1, encoded on an NVIDIA GPU. Measured on 1080p60 game footage it
 * comes out 27-40% smaller than `proxyArgs` at equal or better quality (VMAF 90-92
 * vs 89-90) and takes about as long to make, so it arrives sooner (#56).
 *
 * Only for a holder whose GPU can encode it and a receiver that can play it.
 */
export function av1ProxyArgs(src: string, out: string): string[] {
  return [
    "-y",
    "-hide_banner",
    "-i", src,
    "-map", "0:v:0",
    "-map", "0:a?",
    "-sn",
    "-dn",
    "-vf", "scale=-2:min(720\\,ih)",
    "-c:v", "av1_nvenc",
    "-preset", "p5",
    "-rc:v", "vbr",
    "-cq:v", "50",
    "-b:v", "0",
    "-maxrate", "2M",
    "-bufsize", "4M",
    "-g", "120",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-b:a", "128k",
    "-movflags", "+faststart",
    out,
  ];
}

/**
 * Run a background encode for as long as `wanted` says its result is still
 * needed. Removing the video, opening another project or turning the setting off
 * stops ffmpeg instead of leaving it to finish a copy nobody will use (#70).
 * Rejects when it was stopped.
 */
export async function encodeWhileWanted(job: {
  args: string[];
  id: string;
  durationSec: number;
  wanted: () => boolean;
  onProgress: (pct: number) => void;
}): Promise<void> {
  const stopIfUnwanted = () => {
    if (!job.wanted()) void ffmpegCancel(job.id).catch(() => {});
  };
  const unlisten = await listen<FfmpegExportProgress>("ffmpeg-progress", (e) => {
    if (e.payload.id !== job.id) return;
    if (e.payload.percent != null) job.onProgress(e.payload.percent);
    // Checked here too: a cancel sent while ffmpeg is still starting is lost.
    stopIfUnwanted();
  });
  const unsubscribe = [
    useEditor.subscribe((s, prev) => {
      if (s.media !== prev.media) stopIfUnwanted();
    }),
    usePrefs.subscribe((s, prev) => {
      if (s.useLocalProxies !== prev.useLocalProxies) stopIfUnwanted();
    }),
  ];
  try {
    if (!job.wanted()) throw new Error("No longer needed");
    await ffmpegRun({
      args: job.args,
      exportId: job.id,
      totalDurationSec: job.durationSec,
      background: true,
    });
  } finally {
    unlisten();
    for (const off of unsubscribe) off();
  }
}

/** Videos at least this big, or taller than 1080p, get an editing copy. */
const PROXY_MIN_BYTES = 1024 * 1024 * 1024;
const PROXY_MIN_HEIGHT = 1081;

interface ProxyState {
  /** mediaId -> encode progress 0..1 while an editing copy is being made. */
  building: Record<string, number>;
}
export const useProxies = create<ProxyState>(() => ({ building: {} }));

const attempted = new Set<string>();
let queue: Promise<unknown> = Promise.resolve();

async function needsProxy(m: MediaItem): Promise<boolean> {
  if (m.kind !== "video" || !m.src || m.srcIsProxy) return false;
  if ((m.height ?? 0) >= PROXY_MIN_HEIGHT) return true;
  try {
    return (await invoke<number>("file_size", { path: m.src })) >= PROXY_MIN_BYTES;
  } catch {
    return false;
  }
}

/** Is an editing copy of exactly this file still of use? */
function stillWanted(m: MediaItem): boolean {
  return (
    usePrefs.getState().useLocalProxies &&
    useEditor.getState().media.some((x) => x.id === m.id && x.src === m.src)
  );
}

async function buildLocalProxy(m: MediaItem): Promise<void> {
  const base = (await appLocalDataDir()).replace(/\\/g, "/").replace(/\/$/, "");
  const dir = `${base}/proxies`;
  const out = `${dir}/${m.id}.mp4`;
  const tmp = `${dir}/${m.id}.tmp.mp4`;
  const setSrc = () =>
    useEditor.setState((s) => ({
      media: s.media.map((x) => (x.id === m.id && x.src === m.src ? { ...x, previewSrc: out } : x)),
    }));

  if (await invoke<boolean>("path_exists", { path: out })) {
    setSrc();
    return;
  }
  await invoke("ensure_dir", { path: dir });
  const id = `localproxy-${m.id}-${Date.now()}`;
  useProxies.setState((s) => ({ building: { ...s.building, [m.id]: 0 } }));
  try {
    await encodeWhileWanted({
      args: proxyArgs(m.src, tmp),
      id,
      durationSec: m.durationSec ?? 0,
      wanted: () => stillWanted(m),
      onProgress: (pct) => useProxies.setState((s) => ({ building: { ...s.building, [m.id]: pct } })),
    });
    await invoke("rename_path", { from: tmp, to: out });
    setSrc();
  } catch (err) {
    if (stillWanted(m)) console.warn(`Couldn't make an editing copy of ${m.name}:`, err);
    await invoke("remove_file", { path: tmp }).catch(() => {});
  } finally {
    useProxies.setState((s) => {
      const building = { ...s.building };
      delete building[m.id];
      return { building };
    });
  }
}

/** Queue editing copies (one at a time) for big videos in the project. */
function scan(): void {
  if (!usePrefs.getState().useLocalProxies) return;
  for (const m of useEditor.getState().media) {
    if (attempted.has(m.id) || m.kind !== "video" || !m.src || m.srcIsProxy) continue;
    attempted.add(m.id);
    queue = queue
      .then(async () => {
        const current = useEditor.getState().media.find((x) => x.id === m.id);
        if (current && stillWanted(current)) {
          if (current.previewSrc && (await invoke<boolean>("path_exists", { path: current.previewSrc }))) return;
          if (await needsProxy(current)) await buildLocalProxy(current);
          if (stillWanted(current)) return;
        }
        // Removed (or relinked, or the setting went off) before it was done. Let
        // it be picked up again if it comes back, e.g. by undoing the removal.
        attempted.delete(m.id);
        scan();
      })
      .catch((err) => console.warn("proxy queue:", err));
  }
}

/** Keeps editing copies made for the project's big videos (desktop only). */
export function useLocalProxies(): void {
  const enabled = usePrefs((s) => s.useLocalProxies);
  const cpuPercent = usePrefs((s) => s.optimizeCpuPercent);
  // Takes effect right away, also on a copy that's being made.
  useEffect(() => {
    if (!isTauri()) return;
    invoke("set_background_cpu_limit", { percent: cpuPercent }).catch((err) =>
      console.warn("Couldn't set the CPU limit:", err),
    );
  }, [cpuPercent]);
  useEffect(() => {
    if (!isTauri() || !enabled) return;
    scan();
    return useEditor.subscribe((s, prev) => {
      if (s.media !== prev.media) scan();
    });
  }, [enabled]);
}

/** The file the preview should play for `m`. */
export function previewPath(m: MediaItem): string {
  if (m.previewSrc && !m.srcIsProxy && usePrefs.getState().useLocalProxies) return m.previewSrc;
  return m.src;
}
