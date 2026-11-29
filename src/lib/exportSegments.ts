// Segmented export: the timeline is rendered as a run of short video chunks
// (several encoding at once) plus one audio pass, then joined without
// re-encoding.
//
// One ffmpeg run over a whole long edit opens a decoder for every clip at
// once, which is slow to feed and heavy on RAM/VRAM, and it encodes one frame
// at a time, so NVENC sits mostly idle. Chunks each open only the clips inside
// their own window, and running a few side by side keeps the GPU busy.

import { splitKeyframes } from "@/lib/clips";
import type { Clip, MediaClip } from "@/types";

/** Target chunk length. Long enough that ffmpeg start-up is noise. */
export const SEGMENT_SEC = 60;

export interface Segment {
  index: number;
  startSec: number;
  durationSec: number;
}

/**
 * Cuts [0, total) into chunks whose boundaries fall exactly on frame
 * boundaries, so the joined video keeps a constant frame rate. The last chunk
 * takes the remainder (merged into the previous one when it would be tiny).
 */
export function planSegments(totalSec: number, fps: number, segmentSec = SEGMENT_SEC): Segment[] {
  const totalFrames = Math.max(1, Math.round(totalSec * fps));
  const perSeg = Math.max(1, Math.round(segmentSec * fps));
  const out: Segment[] = [];
  let frame = 0;
  while (frame < totalFrames) {
    let len = Math.min(perSeg, totalFrames - frame);
    // Fold a short tail into this chunk rather than making a stub.
    if (totalFrames - (frame + len) < perSeg / 4) len = totalFrames - frame;
    out.push({ index: out.length, startSec: frame / fps, durationSec: len / fps });
    frame += len;
  }
  return out;
}

const EPS = 1e-4;

/**
 * The clips overlapping [from, to), trimmed to that window and moved so the
 * window starts at 0. Media in-points and keyframes follow the trim, so every
 * frame renders exactly as it does in the full timeline.
 */
export function windowClips(clips: Record<string, Clip>, from: number, to: number): Record<string, Clip> {
  const out: Record<string, Clip> = {};
  for (const [id, original] of Object.entries(clips)) {
    const end = original.startSec + original.durationSec;
    if (end <= from + EPS || original.startSec >= to - EPS) continue;
    let c: Clip = original;
    if (c.startSec < from) {
      const off = from - c.startSec;
      const { right } = splitKeyframes(c, off);
      c = { ...c, ...right, startSec: from, durationSec: c.durationSec - off } as Clip;
      if (c.kind !== "text") {
        const mc = c as MediaClip;
        c = { ...mc, sourceInSec: mc.sourceInSec + off * (mc.speed ?? 1) } as Clip;
      }
    }
    if (c.startSec + c.durationSec > to) {
      const keep = to - c.startSec;
      const { left } = splitKeyframes(c, keep);
      c = { ...c, ...left, durationSec: keep } as Clip;
    }
    out[id] = { ...c, startSec: c.startSec - from } as Clip;
  }
  return out;
}

/** An ffmpeg concat-demuxer list for `paths`. */
export function concatList(paths: string[]): string {
  return paths.map((p) => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n") + "\n";
}
