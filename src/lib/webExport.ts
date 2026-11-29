import type { FFmpeg } from "@ffmpeg/ffmpeg";
import { compileExport, fontKeyFor, type ExportOptions, type FontKey } from "@/lib/exportFfmpeg";
import type { ExportInputs } from "@/lib/exportFfmpeg";

// Export in the browser editor: the same ffmpeg command the desktop app runs
// (compileExport), executed by ffmpeg.wasm in a worker. Source files are
// mounted read-only (WORKERFS), so even multi-GB videos aren't copied into
// memory; only the finished file is, before it's handed to the browser as a
// download. Single-threaded WebAssembly is several times slower than native
// ffmpeg — the dialog says so and points at the desktop app for long videos.

export interface WebExportProgress {
  /** 0..1 */
  percent: number;
  /** Seconds of output encoded so far. */
  outTimeSec: number;
  /** Encoding speed vs real time, e.g. 0.4 (= 0.4x). */
  speed?: number;
  /** "loading" while the 32 MB ffmpeg core downloads (first export only). */
  phase: "loading" | "encoding" | "saving";
}

// Free, metric-compatible stand-ins for the Windows fonts the desktop export
// uses (Arial -> Arimo, Times -> Tinos, Courier -> Cousine, Impact -> Anton,
// Comic Sans -> Comic Neue). Fetched only when a text clip needs one.
const FONT_URLS: Record<FontKey, () => Promise<string>> = {
  arial: () => import("@expo-google-fonts/arimo/400Regular/Arimo_400Regular.ttf?url").then((m) => m.default),
  trebuc: () => import("@expo-google-fonts/arimo/400Regular/Arimo_400Regular.ttf?url").then((m) => m.default),
  times: () => import("@expo-google-fonts/tinos/400Regular/Tinos_400Regular.ttf?url").then((m) => m.default),
  georgia: () => import("@expo-google-fonts/tinos/400Regular/Tinos_400Regular.ttf?url").then((m) => m.default),
  cour: () => import("@expo-google-fonts/cousine/400Regular/Cousine_400Regular.ttf?url").then((m) => m.default),
  impact: () => import("@expo-google-fonts/anton/400Regular/Anton_400Regular.ttf?url").then((m) => m.default),
  comic: () => import("@expo-google-fonts/comic-neue/400Regular/ComicNeue_400Regular.ttf?url").then((m) => m.default),
};

let ffmpegPromise: Promise<FFmpeg> | null = null;

async function getFFmpeg(): Promise<FFmpeg> {
  ffmpegPromise ??= (async () => {
    const [{ FFmpeg }, core, wasm] = await Promise.all([
      import("@ffmpeg/ffmpeg"),
      import("@ffmpeg/core?url"),
      import("@ffmpeg/core/wasm?url"),
    ]);
    const ff = new FFmpeg();
    await ff.load({ coreURL: core.default, wasmURL: wasm.default });
    return ff;
  })().catch((err) => {
    ffmpegPromise = null;
    throw err;
  });
  return ffmpegPromise;
}

/** Can this browser run the export at all? */
export function webExportSupported(): boolean {
  return typeof WebAssembly === "object" && typeof Worker === "function";
}

let active: { ff: FFmpeg; cancelled: boolean } | null = null;

/** Stop a running export. The worker is torn down; the next export reloads it. */
export function cancelWebExport(): void {
  if (!active) return;
  active.cancelled = true;
  active.ff.terminate();
  ffmpegPromise = null;
}

function extOf(name: string): string {
  const m = /\.([a-z0-9]{1,5})$/i.exec(name);
  return m ? m[1].toLowerCase() : "bin";
}

/**
 * Render the timeline and return the finished file. `fileName` decides the
 * container (".mp4").
 */
export async function runWebExport(
  inputs: ExportInputs,
  opts: Omit<ExportOptions, "outputPath" | "fontFile" | "videoCodec" | "x264Preset">,
  fileName: string,
  onProgress: (p: WebExportProgress) => void,
): Promise<Blob> {
  if (active) throw new Error("An export is already running.");
  onProgress({ percent: 0, outTimeSec: 0, phase: "loading" });
  const ff = await getFFmpeg();
  const job = { ff, cancelled: false };
  active = job;

  const outPath = `/out/${fileName.replace(/[^\w.-]+/g, "_")}`;
  const compiled = compileExport(inputs, {
    ...opts,
    outputPath: outPath,
    videoCodec: "libx264",
    shareInputs: true,
    // "veryfast" is ~3x quicker than "medium" for a slightly bigger file —
    // the right trade when the encoder is WebAssembly.
    x264Preset: "veryfast",
    fontFile: (key) => `/fonts/${key}.ttf`,
  });

  // Every `-i` is a blob: URL (imported files, collaboration downloads). Mount
  // them under /in with their real extensions so ffmpeg can tell images from
  // video, and point the arguments at the mounted names.
  const nameBySrc = new Map<string, string>();
  for (const m of inputs.media) {
    nameBySrc.set(m.src, m.name);
    for (const t of m.audioTracks ?? []) if (t.filepath) nameBySrc.set(t.filepath, `${m.name}.track${t.index}.m4a`);
  }
  const args = [...compiled.args];
  const blobs: Array<{ name: string; data: Blob }> = [];
  // Each clip of a video is its own seeked `-i`, so one source can appear many
  // times; mount it once.
  const mountedBySrc = new Map<string, string>();
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] !== "-i") continue;
    const src = args[i + 1];
    const mounted = mountedBySrc.get(src);
    if (mounted) {
      args[i + 1] = mounted;
      continue;
    }
    const res = await fetch(src).catch(() => null);
    if (!res || !res.ok) {
      throw new Error(
        `Couldn't read "${nameBySrc.get(src) ?? src}". If the page was reloaded since it was added, re-add the file and try again.`,
      );
    }
    const name = `in${blobs.length}.${extOf(nameBySrc.get(src) ?? "")}`;
    blobs.push({ name, data: await res.blob() });
    args[i + 1] = `/in/${name}`;
    mountedBySrc.set(src, args[i + 1]);
  }

  const logTail: string[] = [];
  const onLog = ({ message }: { message: string }) => {
    logTail.push(message);
    if (logTail.length > 30) logTail.shift();
    const t = /time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(message);
    if (t) {
      const sec = Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]);
      const sp = /speed=\s*([\d.]+)x/.exec(message);
      onProgress({
        percent: Math.min(0.999, sec / Math.max(0.001, compiled.totalDurationSec)),
        outTimeSec: sec,
        speed: sp ? Number(sp[1]) : undefined,
        phase: "encoding",
      });
    }
  };

  const { FFFSType } = await import("@ffmpeg/ffmpeg");
  let mounted = false;
  try {
    await ff.createDir("/in").catch(() => {});
    await ff.createDir("/out").catch(() => {});
    await ff.createDir("/fonts").catch(() => {});
    await ff.mount(FFFSType.WORKERFS, { blobs }, "/in");
    mounted = true;

    const fonts = new Set(
      Object.values(inputs.clips)
        .filter((c) => c.kind === "text")
        .map((c) => fontKeyFor((c as { fontFamily: string }).fontFamily)),
    );
    for (const key of fonts) {
      const url = await FONT_URLS[key]();
      const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
      await ff.writeFile(`/fonts/${key}.ttf`, bytes);
    }

    ff.on("log", onLog);
    onProgress({ percent: 0, outTimeSec: 0, phase: "encoding" });
    const code = await ff.exec(args);
    if (job.cancelled) throw new Error("Export cancelled.");
    if (code !== 0) {
      const reason = logTail.filter((l) => /error|invalid|failed|cannot|no such/i.test(l)).slice(-3).join("\n");
      throw new Error(`Export failed${reason ? `:\n${reason}` : ` (ffmpeg exit code ${code}).`}`);
    }

    onProgress({ percent: 1, outTimeSec: compiled.totalDurationSec, phase: "saving" });
    const data = await ff.readFile(outPath);
    await ff.deleteFile(outPath).catch(() => {});
    if (typeof data === "string") throw new Error("Export produced no video.");
    return new Blob([data as BlobPart], { type: "video/mp4" });
  } catch (err) {
    if (job.cancelled) throw new Error("Export cancelled.");
    if (err instanceof Error && /memory|out of bounds|RangeError/i.test(err.message)) {
      throw new Error(
        "The browser ran out of memory for this export. Try a lower resolution or a shorter range, or use the desktop app for long videos.",
      );
    }
    throw err;
  } finally {
    if (!job.cancelled) {
      ff.off("log", onLog);
      if (mounted) await ff.unmount("/in").catch(() => {});
    }
    active = null;
  }
}

/** Hand a finished export to the browser as a download. */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
