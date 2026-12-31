// Frames for the pictures along a video clip on the timeline (#75).
//
// One hidden <video> seeks through the source and draws small stills, one at a
// time and only for what's on screen. It waits while the timeline plays, so it
// never competes with the preview for decoding. Frames are kept for the session.

import { useEffect, useSyncExternalStore } from "react";
import { toPlayableUrl } from "@/lib/media";
import { previewPath } from "@/lib/proxy";
import { useEditor } from "@/state/editor";
import type { MediaItem } from "@/types";

const FRAME_HEIGHT = 90;
const MAX_FRAMES = 1500;
const SEEK_TIMEOUT_MS = 10_000;
/** Release the source file after this long with nothing to do. */
const IDLE_MS = 5_000;

interface Job {
  media: MediaItem;
  sec: number;
}

const frames = new Map<string, string>();
/** Failed seeks per source; a file that can't be read isn't tried forever. */
const failures = new Map<string, number>();
const wanted = new Map<object, Job[]>();
const listeners = new Set<() => void>();
let version = 0;
let running = false;

const sourceKey = (m: MediaItem) => `${m.id}|${m.src}`;
const frameKey = (m: MediaItem, sec: number) => `${sourceKey(m)}|${sec}`;

export function filmFrame(media: MediaItem, sec: number): string | undefined {
  return frames.get(frameKey(media, sec));
}

/** Ask for the frames at `secs`, and re-render as they arrive. */
export function useFilmFrames(media: MediaItem, secs: number[]): void {
  useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => version,
  );
  const list = secs.join(",");
  useEffect(() => {
    if (!list) return;
    const owner = {};
    // Let a zoom, scroll or trim settle first.
    const timer = setTimeout(() => {
      wanted.set(owner, list.split(",").map((s) => ({ media, sec: Number(s) })));
      void run();
    }, 200);
    return () => {
      clearTimeout(timer);
      wanted.delete(owner);
    };
  }, [media, list]);
}

function nextJob(): Job | undefined {
  for (const jobs of wanted.values()) {
    for (const job of jobs) {
      if (!frames.has(frameKey(job.media, job.sec)) && (failures.get(sourceKey(job.media)) ?? 0) < 3) return job;
    }
  }
  return undefined;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function once(el: HTMLVideoElement, event: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (err?: Error) => {
      clearTimeout(timer);
      el.removeEventListener(event, ok);
      el.removeEventListener("error", bad);
      if (err) reject(err);
      else resolve();
    };
    const ok = () => done();
    const bad = () => done(new Error("can't read the video"));
    const timer = setTimeout(() => done(new Error("timed out")), SEEK_TIMEOUT_MS);
    el.addEventListener(event, ok);
    el.addEventListener("error", bad);
  });
}

/**
 * Resolves when the video has a new frame to draw. "seeked" alone can come a
 * moment early, and the picture drawn then is still the previous one.
 */
function framePresented(video: HTMLVideoElement): Promise<void> {
  return new Promise((resolve) => {
    if ("requestVideoFrameCallback" in video) video.requestVideoFrameCallback(() => resolve());
  });
}

async function run(): Promise<void> {
  if (running) return;
  running = true;
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  video.playsInline = true;
  video.crossOrigin = "anonymous";
  const canvas = document.createElement("canvas");
  let loaded = "";
  let idleSince = Date.now();
  try {
    for (;;) {
      const job = nextJob();
      if (!job || useEditor.getState().isPlaying) {
        if (!job && Date.now() - idleSince > IDLE_MS) return;
        await sleep(200);
        continue;
      }
      try {
        const url = toPlayableUrl(previewPath(job.media));
        if (loaded !== url) {
          loaded = url;
          const ready = once(video, "loadeddata");
          video.src = url;
          await ready;
        }
        const seeked = once(video, "seeked");
        const shown = framePresented(video);
        video.currentTime = Math.min(job.sec, Math.max(0, video.duration - 0.05));
        await seeked;
        await Promise.race([shown, sleep(250)]);
        canvas.height = FRAME_HEIGHT;
        canvas.width = Math.max(1, Math.round((FRAME_HEIGHT * video.videoWidth) / Math.max(1, video.videoHeight)));
        canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
        frames.set(frameKey(job.media, job.sec), canvas.toDataURL("image/jpeg", 0.6));
        if (frames.size > MAX_FRAMES) frames.delete(frames.keys().next().value!);
        version++;
        listeners.forEach((l) => l());
      } catch (err) {
        loaded = "";
        const key = sourceKey(job.media);
        failures.set(key, (failures.get(key) ?? 0) + 1);
        console.warn(`Timeline frames: ${job.media.name} at ${job.sec}s failed`, err);
      }
      idleSince = Date.now();
    }
  } finally {
    video.removeAttribute("src");
    video.load(); // lets go of the file and its decoder
    running = false;
  }
}

/** Seconds of footage per picture; steps stay close together so pictures keep a similar width. */
const STEPS = [
  0.5, 1, 2, 3, 5, 10, 15, 20, 30, 60, 90, 120, 180, 300, 600, 900, 1200, 1800, 2700, 3600, 5400, 7200, 10800, 21600,
];

/** The shortest step whose pictures are at least `minPx` wide at `pxPerSourceSec`. */
export function filmStep(pxPerSourceSec: number, minPx: number): number {
  return STEPS.find((s) => s * pxPerSourceSec >= minPx) ?? STEPS[STEPS.length - 1];
}
