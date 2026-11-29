import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { create } from "zustand";
import { compileExport, type ExportInputs, type ExportOptions } from "@/lib/exportFfmpeg";
import { concatList, planSegments, SEGMENT_SEC, windowClips } from "@/lib/exportSegments";
import { ffmpegCancel, ffmpegRun, type FfmpegExportProgress } from "@/lib/ffmpeg";
import { useEditor } from "@/state/editor";

/** ffmpeg runs belonging to the active export (one, or several when segmented). */
const runningIds = new Set<string>();

export type ExportStatus = "idle" | "compiling" | "running" | "complete" | "error" | "cancelled";

export interface ExportJob {
  id: string;
  status: ExportStatus;
  percent: number;
  speed?: string;
  fps?: string;
  etaSec?: number;
  outTimeSec?: number;
  outputPath: string;
  totalDurationSec: number;
  error?: string;
  /** Last few stderr lines, in case the user wants to debug a failed export. */
  log: string[];
}

interface ExportsState {
  active: ExportJob | null;

  start: (opts: ExportOptions) => Promise<void>;
  cancel: () => Promise<void>;
  dismiss: () => void;
}

const LOG_TAIL = 40;

export const useExports = create<ExportsState>((set, get) => ({
  active: null,

  start: async (opts) => {
    const existing = get().active;
    if (existing && (existing.status === "compiling" || existing.status === "running")) {
      return; // one export at a time
    }

    const id = crypto.randomUUID();
    const editorState = useEditor.getState();

    let compiled: ReturnType<typeof compileExport>;
    let inputs: ExportInputs;
    // NVENC passed its startup probe, so this machine has a working NVIDIA
    // GPU: decode on it too.
    const runOpts: ExportOptions = { ...opts, gpuDecode: opts.videoCodec === "h264_nvenc" };
    try {
      set({
        active: {
          id,
          status: "compiling",
          percent: 0,
          outputPath: opts.outputPath,
          totalDurationSec: 0,
          log: [],
        },
      });
      inputs = {
        project: editorState.project,
        tracks: editorState.tracks,
        clips: editorState.clips,
        media: editorState.media,
      };
      compiled = compileExport(inputs, runOpts);
    } catch (err) {
      set({
        active: {
          id,
          status: "error",
          percent: 0,
          outputPath: opts.outputPath,
          totalDurationSec: 0,
          error: err instanceof Error ? err.message : String(err),
          log: [],
        },
      });
      return;
    }

    set({
      active: {
        id,
        status: "running",
        percent: 0,
        outputPath: opts.outputPath,
        totalDurationSec: compiled.totalDurationSec,
        log: [],
      },
    });

    let unlisten: UnlistenFn | null = null;
    try {
      // ffmpeg won't create the output's parent directory on its own, so do
      // it here. Handles both forward- and back-slash paths on Windows.
      const parentDir = opts.outputPath.replace(/[\\/][^\\/]+$/, "");
      if (parentDir && parentDir !== opts.outputPath) {
        await invoke("ensure_dir", { path: parentDir });
      }

      const segmented = compiled.totalDurationSec >= SEGMENT_SEC * 2;
      const progress = segmented
        ? segmentedProgress(compiled.totalDurationSec, opts.fps, compiled.hasAudio)
        : null;
      unlisten = await listen<FfmpegExportProgress>("ffmpeg-progress", (e) => {
        if (progress) {
          if (!e.payload.id.startsWith(`${id}_`)) return;
          const merged = progress.update(e.payload);
          set((s) => {
            const cur = s.active;
            if (!cur || cur.id !== id) return s;
            return {
              active: {
                ...cur,
                ...merged,
                log: e.payload.log ? [...cur.log, e.payload.log].slice(-LOG_TAIL) : cur.log,
              },
            };
          });
          return;
        }
        if (e.payload.id !== id) return;
        set((s) => {
          const cur = s.active;
          if (!cur || cur.id !== id) return s;
          const newLog = e.payload.log
            ? [...cur.log, e.payload.log].slice(-LOG_TAIL)
            : cur.log;
          return {
            active: {
              ...cur,
              percent: e.payload.percent ?? cur.percent,
              speed: e.payload.speed ?? cur.speed,
              fps: e.payload.fps ?? cur.fps,
              etaSec: e.payload.etaSec ?? cur.etaSec,
              outTimeSec: e.payload.outTimeSec ?? cur.outTimeSec,
              log: newLog,
            },
          };
        });
      });

      if (segmented && progress) {
        await runSegmented(id, inputs, runOpts, compiled.totalDurationSec, compiled.hasAudio, progress, () =>
          get().active?.id === id && get().active?.status === "cancelled",
        );
      } else {
        runningIds.add(id);
        try {
          await ffmpegRun({
            args: compiled.args,
            exportId: id,
            totalDurationSec: compiled.totalDurationSec,
          });
        } finally {
          runningIds.delete(id);
        }
      }

      set((s) => {
        const cur = s.active;
        if (!cur || cur.id !== id) return s;
        // If the user cancelled while ffmpeg was running, status will already
        // be "cancelled" — don't overwrite to complete.
        if (cur.status === "cancelled") return s;
        return { active: { ...cur, status: "complete", percent: 1 } };
      });
    } catch (err) {
      set((s) => {
        const cur = s.active;
        if (!cur || cur.id !== id) return s;
        if (cur.status === "cancelled") return s;
        const msg = err instanceof Error ? err.message : String(err);
        return {
          active: {
            ...cur,
            status: "error",
            error: msg,
          },
        };
      });
    } finally {
      if (unlisten) unlisten();
    }
  },

  cancel: async () => {
    const cur = get().active;
    if (!cur) return;
    if (cur.status !== "running" && cur.status !== "compiling") return;
    set({ active: { ...cur, status: "cancelled" } });
    const ids = runningIds.size > 0 ? [...runningIds] : [cur.id];
    await Promise.all(
      ids.map((rid) => ffmpegCancel(rid).catch((err) => console.warn("ffmpeg_cancel failed:", err))),
    );
  },

  dismiss: () => set({ active: null }),
}));

// ── Segmented export ──
//
// 1. Audio, chunk by chunk, as lossless PCM (light: only audio is decoded).
// 2. One AAC encode of all of it in the background — while
// 3. the video chunks render, several at once, each opening only its own clips.
// 4. Join: chunks back to back plus the audio, all stream copies.
// AAC can't be encoded in chunks and joined without a click at every seam,
// and one encode of a long timeline takes a minute or more on one core, so
// it runs alongside the GPU work instead of after it.

/** How many video chunks encode at once. NVENC on GeForce allows 8 sessions. */
const PARALLEL_NVENC = 3;
const PARALLEL_X264 = 2; // x264 already spreads one encode over every core
const PARALLEL_AUDIO = 6;
/** Share of the progress bar for the audio chunks (they're quick). */
const AUDIO_WEIGHT = 0.1;

type ProgressPatch = Pick<ExportJob, "percent" | "speed" | "fps" | "etaSec" | "outTimeSec">;

interface SegmentedProgress {
  /** Registers a chunk run, its timeline length, and its weight in the bar. */
  addChunk(runId: string, durationSec: number, weight?: number): void;
  finishChunk(runId: string): void;
  update(p: FfmpegExportProgress): ProgressPatch;
}

/** Folds the progress of every chunk into one bar, speed and ETA. */
function segmentedProgress(totalSec: number, fps: number, hasAudio: boolean): SegmentedProgress {
  const started = performance.now();
  const chunks = new Map<string, { len: number; weight: number; done: number }>();
  const units = totalSec * (1 + (hasAudio ? AUDIO_WEIGHT : 0));
  return {
    addChunk(runId, len, weight = 1) {
      chunks.set(runId, { len, weight, done: 0 });
    },
    finishChunk(runId) {
      const c = chunks.get(runId);
      if (c) c.done = c.len;
    },
    update(p) {
      const c = chunks.get(p.id);
      // ffmpeg reports N/A before its first frame.
      if (c && Number.isFinite(p.outTimeSec)) c.done = Math.min(c.len, Math.max(0, p.outTimeSec!));
      let doneUnits = 0;
      let videoSec = 0;
      for (const ch of chunks.values()) {
        doneUnits += ch.done * ch.weight;
        if (ch.weight === 1) videoSec += ch.done;
      }
      const wall = (performance.now() - started) / 1000;
      const rate = wall > 1 ? doneUnits / wall : 0; // progress units per second
      return {
        // The join at the end is a quick stream copy; leave it the last 2%.
        percent: Math.min(0.98, (doneUnits / units) * 0.98),
        outTimeSec: videoSec,
        speed: rate > 0 ? `${rate.toFixed(2)}x` : undefined,
        fps: rate > 0 ? (rate * fps).toFixed(0) : undefined,
        etaSec: rate > 0 ? (units - doneUnits) / rate : undefined,
      };
    },
  };
}

async function runSegmented(
  id: string,
  inputs: ExportInputs,
  opts: ExportOptions,
  totalSec: number,
  hasAudio: boolean,
  progress: SegmentedProgress,
  isCancelled: () => boolean,
): Promise<void> {
  const out = opts.outputPath;
  const segments = planSegments(totalSec, opts.fps);
  const num = (i: number) => String(i).padStart(3, "0");
  // MP4, not MKV: Matroska rounds timestamps to whole milliseconds, which the
  // join would copy into the final file as frame-time jitter.
  const videoPart = (i: number) => `${out}.part${num(i)}.mp4`;
  const audioPart = (i: number) => `${out}.part${num(i)}.wav`;
  const audioList = `${out}.audio.txt`;
  const audioPath = `${out}.audio.m4a`;
  const videoList = `${out}.parts.txt`;
  const temps = [
    ...segments.flatMap((s) => [videoPart(s.index), audioPart(s.index)]),
    audioList,
    audioPath,
    videoList,
  ];

  const run = async (runId: string, args: string[], dur: number) => {
    if (isCancelled()) throw new Error("cancelled");
    runningIds.add(runId);
    try {
      await ffmpegRun({ args, exportId: runId, totalDurationSec: dur });
    } finally {
      runningIds.delete(runId);
    }
    if (isCancelled()) throw new Error("cancelled");
  };
  const stopAll = () =>
    Promise.all([...runningIds].filter((r) => r.startsWith(`${id}_`)).map((r) => ffmpegCancel(r).catch(() => {})));

  /** Runs `job` for every segment, `parallel` at a time; first failure stops the rest. */
  const pool = async (parallel: number, job: (seg: (typeof segments)[number]) => Promise<void>) => {
    const queue = [...segments];
    let failure: unknown = null;
    const worker = async () => {
      while (queue.length > 0 && failure === null) {
        const seg = queue.shift()!;
        try {
          await job(seg);
        } catch (err) {
          if (failure === null) failure = err;
          await stopAll();
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(parallel, segments.length) }, worker));
    if (failure !== null) throw failure;
  };
  const windowOf = (seg: (typeof segments)[number]) => ({
    ...inputs,
    clips: windowClips(inputs.clips, seg.startSec, seg.startSec + seg.durationSec),
  });

  try {
    // 1 + 2. Audio chunks, then their AAC encode in the background.
    let audioEncode: Promise<unknown> = Promise.resolve(null);
    if (hasAudio) {
      await pool(PARALLEL_AUDIO, async (seg) => {
        const runId = `${id}_a${seg.index}`;
        progress.addChunk(runId, seg.durationSec, AUDIO_WEIGHT);
        const compiled = compileExport(windowOf(seg), {
          ...opts,
          streams: "audio",
          audioCodec: "pcm",
          forceAudio: true,
          durationSec: seg.durationSec,
          outputPath: audioPart(seg.index),
        });
        await run(runId, compiled.args, seg.durationSec);
        progress.finishChunk(runId);
      });
      await invoke("write_text_file", { path: audioList, contents: concatList(segments.map((s) => audioPart(s.index))) });
      audioEncode = run(
        `${id}_aac`,
        ["-f", "concat", "-safe", "0", "-i", audioList, "-c:a", "aac", "-b:a", `${opts.audioBitrateKbps}k`, "-y", audioPath],
        totalSec,
      ).then(
        () => null,
        (err: unknown) => err,
      );
    }

    // 3. Video chunks.
    await pool(opts.videoCodec === "h264_nvenc" ? PARALLEL_NVENC : PARALLEL_X264, async (seg) => {
      const runId = `${id}_v${seg.index}`;
      progress.addChunk(runId, seg.durationSec);
      const chunk = (gpuDecode: boolean | undefined) =>
        compileExport(windowOf(seg), {
          ...opts,
          gpuDecode,
          streams: "video",
          durationSec: seg.durationSec,
          outputPath: videoPart(seg.index),
        });
      try {
        await run(runId, chunk(opts.gpuDecode).args, seg.durationSec);
      } catch (err) {
        // A source the GPU can't decode (or a GPU filter that can't take
        // it) fails the chunk; render that chunk again on the CPU.
        if (!opts.gpuDecode || isCancelled()) throw err;
        console.warn(`Export chunk ${seg.index} failed with GPU decoding, retrying on the CPU:`, err);
        await run(runId, chunk(false).args, seg.durationSec);
      }
      progress.finishChunk(runId);
    }).catch(async (err) => {
      await stopAll();
      await audioEncode;
      throw err;
    });
    const audioError = await audioEncode;
    if (audioError !== null) throw audioError;

    // 4. Join.
    await invoke("write_text_file", { path: videoList, contents: concatList(segments.map((s) => videoPart(s.index))) });
    const join = ["-f", "concat", "-safe", "0", "-i", videoList];
    if (hasAudio) join.push("-i", audioPath);
    join.push("-map", "0:v");
    if (hasAudio) join.push("-map", "1:a");
    // No +faststart: moving the index to the front rewrites the whole file
    // (~40 s for 2 GB) and only matters for streaming in a browser.
    join.push("-c", "copy", "-y", out);
    await run(`${id}_join`, join, totalSec);
  } finally {
    await Promise.all(temps.map((path) => invoke("remove_file", { path }).catch(() => {})));
  }
}
