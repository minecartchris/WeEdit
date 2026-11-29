import type { AudioTrackInfo, Clip, MediaClip, MediaItem, TextClip, Track, Transform } from "@/types";

export const MIN_CLIP_DURATION = 0.1;
export const DEFAULT_IMAGE_DURATION = 5;
export const SNAP_PX = 6;
export const TEXT_CHAR_LIMIT = 200;

/** Min/max for the on-stage scale (zoom) multiplier. */
export const MIN_SCALE = 0.1;
export const MAX_SCALE = 4;

/** Min/max for clip playback speed (25% to 1000%, matching common NLEs like
 *  DaVinci Resolve's speed range). */
export const MIN_CLIP_SPEED = 0.25;
export const MAX_CLIP_SPEED = 10;

/** Max length of a cross-clip transition, in seconds. */
export const MAX_TRANSITION_SEC = 5;

/**
 * The clip immediately before `clip` on the same track — the nearest clip whose
 * end is at or before this clip's start. Used as the "outgoing" side of a
 * transition.
 */
export function previousClipOnTrack(
  clips: Record<string, Clip>,
  clip: Clip,
): Clip | null {
  let best: Clip | null = null;
  let bestEnd = -Infinity;
  for (const c of Object.values(clips)) {
    if (c.id === clip.id || c.trackId !== clip.trackId) continue;
    const end = c.startSec + c.durationSec;
    if (end <= clip.startSec + 1e-3 && end > bestEnd) {
      best = c;
      bestEnd = end;
    }
  }
  return best;
}

/**
 * Backfill transform fields on a clip loaded from disk. Projects saved before
 * positioning existed have no xPct/yPct/scale; default them to centered /
 * natural size so old projects open unchanged.
 */
export function normalizeClip(clip: Clip): Clip {
  const xPct = typeof clip.xPct === "number" ? clip.xPct : 50;
  const yPct = typeof clip.yPct === "number" ? clip.yPct : 50;
  const scale = typeof clip.scale === "number" ? clip.scale : 1;
  const rotation = typeof clip.rotation === "number" ? clip.rotation : 0;
  const tilt = typeof clip.tilt === "number" ? clip.tilt : 0;
  // Keyframes saved before rotation/tilt were animatable lack those fields;
  // default them to 0 so interpolation doesn't produce NaN.
  const keyframes = clip.keyframes?.map((k) => ({
    ...k,
    rotation: typeof k.rotation === "number" ? k.rotation : 0,
    tilt: typeof k.tilt === "number" ? k.tilt : 0,
  }));
  return { ...clip, xPct, yPct, scale, rotation, tilt, keyframes } as Clip;
}

export function normalizeClips(
  clips: Record<string, Clip>,
): Record<string, Clip> {
  const out: Record<string, Clip> = {};
  for (const [id, c] of Object.entries(clips)) out[id] = normalizeClip(c);
  return out;
}

/** How close (seconds) a keyframe must be to the playhead to count as "here". */
export const KEYFRAME_EPSILON = 0.02;

function lerp(a: number, b: number, f: number): number {
  return a + (b - a) * f;
}

/**
 * The effective transform of a clip at a given timeline time. With no keyframes
 * the static xPct/yPct/scale are used; otherwise the surrounding keyframes are
 * linearly interpolated (clamped to the first/last outside their range).
 */
/** The full animated transform — every field is keyframable. */
export type ResolvedTransform = Transform;

export function resolveTransform(clip: MediaClip | TextClip, playheadSec: number): ResolvedTransform {
  const kfs = clip.keyframes;
  if (!kfs || kfs.length === 0) {
    return {
      xPct: clip.xPct,
      yPct: clip.yPct,
      scale: clip.scale,
      rotation: clip.rotation,
      tilt: clip.tilt,
    };
  }
  const t = playheadSec - clip.startSec;
  if (t <= kfs[0].tSec) return pickTransform(kfs[0]);
  const last = kfs[kfs.length - 1];
  if (t >= last.tSec) return pickTransform(last);
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i];
    const b = kfs[i + 1];
    if (t >= a.tSec && t <= b.tSec) {
      const span = b.tSec - a.tSec || 1;
      const f = (t - a.tSec) / span;
      return {
        xPct: lerp(a.xPct, b.xPct, f),
        yPct: lerp(a.yPct, b.yPct, f),
        scale: lerp(a.scale, b.scale, f),
        rotation: lerp(a.rotation, b.rotation, f),
        tilt: lerp(a.tilt, b.tilt, f),
      };
    }
  }
  return pickTransform(last);
}

function pickTransform(t: ResolvedTransform): ResolvedTransform {
  return { xPct: t.xPct, yPct: t.yPct, scale: t.scale, rotation: t.rotation, tilt: t.tilt };
}

/** Clamp a single crop-edge percentage into the safe 0..99 range. */
export function clampCropPct(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(99, v));
}

/**
 * CSS `clip-path: inset(...)` for a clip's crop percentages. Returns undefined
 * when there's no crop (or it's a no-op), so callers can spread it in without
 * an extra branch.
 */
export function cropClipPath(crop?: MediaClip["crop"]): string | undefined {
  if (!crop) return undefined;
  const top = clampCropPct(crop.top);
  const right = clampCropPct(crop.right);
  const bottom = clampCropPct(crop.bottom);
  const left = clampCropPct(crop.left);
  if (top === 0 && right === 0 && bottom === 0 && left === 0) return undefined;
  return `inset(${top}% ${right}% ${bottom}% ${left}%)`;
}

/** Convert a percentage (0..100) of a dimension to pixels, and back. */
export function pctToPx(pct: number, dimensionPx: number): number {
  return Math.round((pct / 100) * dimensionPx);
}
export function pxToPct(px: number, dimensionPx: number): number {
  if (dimensionPx <= 0) return 0;
  return (px / dimensionPx) * 100;
}

/** Tracks that draw on the stage and share one compositing (zIndex) stack. */
export function isVisualTrack(track: Pick<Track, "kind">): boolean {
  return track.kind === "video" || track.kind === "image";
}

/** Which clip kinds a track kind accepts. Image tracks hold only stills (#50);
 *  video tracks still take images too, so older projects keep working. */
export function trackAcceptsClipKind(trackKind: Track["kind"], clipKind: Clip["kind"]): boolean {
  switch (trackKind) {
    case "text":  return clipKind === "text";
    case "audio": return clipKind === "audio";
    case "image": return clipKind === "image";
    case "video": return clipKind === "video" || clipKind === "image";
  }
  return false;
}

/** Which media kinds can land on a given track kind. */
export function isMediaCompatibleWithTrack(
  kind: MediaItem["kind"],
  track: Track,
): boolean {
  return trackAcceptsClipKind(track.kind, kind);
}

/** The track "add to timeline" should use for a media kind: images go to an
 *  image track when there is one, otherwise the first compatible track. */
export function findTrackForMedia(kind: MediaItem["kind"], tracks: Track[]): Track | undefined {
  if (kind === "image") {
    const imageTrack = tracks.find((t) => t.kind === "image");
    if (imageTrack) return imageTrack;
  }
  return tracks.find((t) => isMediaCompatibleWithTrack(kind, t));
}

/** Build a fresh MediaClip from a media item dropped onto a track at time t. */
export function makeClipFromMedia(
  media: MediaItem,
  trackId: string,
  startSec: number,
): MediaClip {
  const id = crypto.randomUUID();
  const durationSec =
    media.kind === "image"
      ? DEFAULT_IMAGE_DURATION
      : media.durationSec && media.durationSec > 0
      ? media.durationSec
      : DEFAULT_IMAGE_DURATION;
  return {
    id,
    trackId,
    startSec: Math.max(0, startSec),
    durationSec,
    sourceInSec: 0,
    kind: media.kind,
    mediaId: media.id,
    opacity: 1,
    volume: 1,
    xPct: 50,
    yPct: 50,
    scale: 1,
    rotation: 0,
    tilt: 0,
  };
}

/**
 * Snap a candidate timeline value (sec) to nearby anchors (other clip edges and
 * the playhead) when the screen-space distance is within SNAP_PX.
 */
export function snapToAnchors(
  candidateSec: number,
  anchorsSec: number[],
  pxPerSec: number,
): number {
  let best = candidateSec;
  let bestPx = SNAP_PX + 1;
  for (const a of anchorsSec) {
    const dPx = Math.abs((candidateSec - a) * pxPerSec);
    if (dPx <= SNAP_PX && dPx < bestPx) {
      best = a;
      bestPx = dPx;
    }
  }
  return best;
}

/**
 * All clip edges except the excluded clip(s), so clips being moved don't snap to
 * themselves. Takes a single id or a set of them (a multi-clip drag).
 */
export function clipEdgeAnchors(
  clips: Clip[],
  exclude?: string | ReadonlySet<string>,
): number[] {
  const skip: ReadonlySet<string> | undefined =
    typeof exclude === "string" ? new Set([exclude]) : exclude;
  const out: number[] = [];
  for (const c of clips) {
    if (skip?.has(c.id)) continue;
    out.push(c.startSec, c.startSec + c.durationSec);
  }
  return out;
}

// ── Automatic audio-track labelling ─────────────────────────────────────────
//
// "Audio 1 / Audio 2 / Audio 3" says nothing, and a multi-track OBS or Twitch
// capture is exactly where it matters: those recordings carry a stream title per
// source ("Game", "Mic/Aux", "Desktop Audio"), which ffprobe hands us on import
// as AudioTrackInfo.title. So a track can almost always name itself from the
// audio actually sitting on it.

/** Longest auto-generated track name, so the track header can still show it. */
const TRACK_LABEL_MAX = 22;

/** Common ISO-639 tags worth spelling out; anything else is upper-cased as-is. */
const LANGUAGE_NAMES: Record<string, string> = {
  eng: "English",
  spa: "Spanish",
  fra: "French",
  fre: "French",
  deu: "German",
  ger: "German",
  jpn: "Japanese",
  kor: "Korean",
  por: "Portuguese",
  rus: "Russian",
  zho: "Chinese",
  chi: "Chinese",
  nld: "Dutch",
  dut: "Dutch",
  ita: "Italian",
  pol: "Polish",
  swe: "Swedish",
};

function tidyLabel(raw: string, stripExtension = false): string {
  // Only a file name loses its extension — a stream title like "Track.2" is
  // the name the recorder gave it, dot and all.
  const base = stripExtension ? raw.replace(/\.[a-z0-9]{1,5}$/i, "") : raw;
  const cleaned = base
    .replace(/[_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > TRACK_LABEL_MAX
    ? `${cleaned.slice(0, TRACK_LABEL_MAX - 1).trimEnd()}\u2026`
    : cleaned;
}

/**
 * Language tags that say nothing about the audio — "und" is what ffprobe
 * reports for an untagged stream, which is nearly every OBS recording. Naming a
 * track "UND" is worse than falling back to the file name (#52).
 */
const MEANINGLESS_LANGUAGES = new Set(["und", "zxx", "mis", "mul", "qaa"]);

/**
 * Handler names muxers write when nobody named the track ("SoundHandler",
 * "Core Media Audio", "ISO Media file produced by Google Inc."). A real track
 * name ("Mic", "Game", "Discord") never looks like these.
 */
const GENERIC_HANDLER = /handler|^core media|^iso media|^(sound|audio|track ?\d*)$/i;

/**
 * The name a single audio stream carries, or "" when it carries none. A name
 * the user set in WeEdit first, then the stream title (MKV), then the MP4/MOV handler name — where OBS writes the track
 * names set in its Advanced Audio Properties — then a real language.
 */
export function audioStreamName(t: AudioTrackInfo): string {
  if (t.name?.trim()) return tidyLabel(t.name);
  if (t.title?.trim()) return tidyLabel(t.title);
  const handler = t.handlerName?.trim();
  if (handler && !GENERIC_HANDLER.test(handler)) return tidyLabel(handler);
  const lang = t.language?.trim().toLowerCase();
  if (lang && !MEANINGLESS_LANGUAGES.has(lang)) {
    return tidyLabel(LANGUAGE_NAMES[lang] ?? lang.toUpperCase());
  }
  return "";
}

/** The label one audio clip suggests for the track it sits on. */
function labelForAudioClip(clip: MediaClip, media: MediaItem[]): string {
  const m = media.find((mm) => mm.id === clip.mediaId);
  if (!m) return "";
  const clipMuted = clip.mutedTracks ?? [];
  const live = (m.audioTracks ?? []).filter(
    (t) => !t.muted && t.filepath && !clipMuted.includes(t.index),
  );
  // Only a single live stream names the track after that stream — with two or
  // more audible at once the track is a mix, and the source file's name is the
  // honest description of it.
  if (live.length === 1) {
    const named = audioStreamName(live[0]);
    if (named) return named;
  }
  return tidyLabel(m.name, true);
}

/**
 * The name a track would give itself from its contents, or null when there's
 * nothing to go on (an empty track, or media that's gone missing). When the
 * track holds clips that suggest different names, the most common one wins.
 */
export function autoTrackLabel(
  track: Track,
  clips: Record<string, Clip>,
  media: MediaItem[],
): string | null {
  const votes = new Map<string, number>();
  for (const id of track.clipIds) {
    const c = clips[id];
    if (!c || c.kind !== "audio") continue;
    const label = labelForAudioClip(c as MediaClip, media);
    if (label) votes.set(label, (votes.get(label) ?? 0) + 1);
  }
  if (votes.size === 0) return null;
  let best: string | null = null;
  let bestCount = 0;
  // Map iteration is insertion-ordered, so a tie keeps the earliest clip's
  // label — stable across runs rather than depending on object key order.
  for (const [label, count] of votes) {
    if (count > bestCount) {
      best = label;
      bestCount = count;
    }
  }
  return best;
}

/** Appends " 2", " 3"… until the name isn't already taken. */
export function uniqueTrackName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  for (let i = 2; i < 999; i++) {
    const candidate = `${name} ${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return name;
}

/**
 * The effective volume of a clip at a timeline time. With no volume keyframes
 * this is the clip's static `volume`; otherwise the surrounding keyframes are
 * interpolated linearly and held flat outside their range — the same
 * clamp-and-lerp `resolveTransform` uses, so the two read consistently.
 */
export function resolveVolume(clip: MediaClip, playheadSec: number): number {
  const kfs = clip.volumeKeyframes;
  if (!kfs || kfs.length === 0) return clip.volume;
  const t = playheadSec - clip.startSec;
  if (t <= kfs[0].tSec) return kfs[0].volume;
  const last = kfs[kfs.length - 1];
  if (t >= last.tSec) return last.volume;
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i];
    const b = kfs[i + 1];
    if (t >= a.tSec && t <= b.tSec) {
      const span = b.tSec - a.tSec || 1;
      return lerp(a.volume, b.volume, (t - a.tSec) / span);
    }
  }
  return last.volume;
}

/** Keyframes moved `by` seconds earlier (clip-relative). Keys that land before
 *  0 are kept: interpolation across 0 then still gives the right value at the
 *  clip's (new) first frame. */
export function shiftKeyframes<K extends { tSec: number }>(keys: K[] | undefined, by: number): K[] | undefined {
  return keys?.map((k) => ({ ...k, tSec: k.tSec - by }));
}

/**
 * Split one clip's transform + volume keyframes at `offset` seconds into it
 * (#63). The left part keeps only the keys before the cut and the right part
 * only the keys after it, moved so they stay on the same frames. Each side gets
 * a key at the cut holding the value there, so a cut through the middle of an
 * animation looks exactly as it did — nothing replays and nothing jumps.
 */
export function splitKeyframes(
  clip: Clip,
  offset: number,
): { left: Partial<Clip>; right: Partial<Clip> } {
  const EPS = 1e-4;
  const at = clip.startSec + offset;
  const left: Record<string, unknown> = {};
  const right: Record<string, unknown> = {};
  const kfs = (clip as MediaClip).keyframes;
  if (kfs && kfs.length > 0) {
    const v = resolveTransform(clip as MediaClip, at);
    left.keyframes = [...kfs.filter((k) => k.tSec < offset - EPS), { tSec: offset, ...v }];
    right.keyframes = [{ tSec: 0, ...v }, ...kfs.filter((k) => k.tSec > offset + EPS).map((k) => ({ ...k, tSec: k.tSec - offset }))];
  }
  const vks = clip.kind === "text" ? undefined : (clip as MediaClip).volumeKeyframes;
  if (vks && vks.length > 0) {
    const volume = resolveVolume(clip as MediaClip, at);
    left.volumeKeyframes = [...vks.filter((k) => k.tSec < offset - EPS), { tSec: offset, volume }];
    right.volumeKeyframes = [{ tSec: 0, volume }, ...vks.filter((k) => k.tSec > offset + EPS).map((k) => ({ ...k, tSec: k.tSec - offset }))];
  }
  return { left: left as Partial<Clip>, right: right as Partial<Clip> };
}

/**
 * How far a whole selection can slide along the timeline without any of its
 * clips colliding with a clip that isn't moving — the delta window for a
 * multi-clip drag (#39). Moving clips are invisible to each other, so a video
 * and its detached audio keep their relative offset (that's the point), and the
 * tightest clip in the selection limits the group.
 */
export function groupMoveWindow(
  movingIds: readonly string[],
  allClips: Record<string, Clip>,
): { min: number; max: number } {
  const moving = new Set(movingIds);
  let min = -Infinity;
  let max = Infinity;
  let any = false;

  for (const id of movingIds) {
    const c = allClips[id];
    if (!c) continue;
    any = true;
    const end = c.startSec + c.durationSec;
    let lo = -c.startSec; // the timeline starts at 0
    let hi = Infinity;
    for (const other of Object.values(allClips)) {
      if (moving.has(other.id) || other.trackId !== c.trackId) continue;
      const otherEnd = other.startSec + other.durationSec;
      if (otherEnd <= c.startSec + 1e-6) {
        lo = Math.max(lo, otherEnd - c.startSec);
      } else if (other.startSec >= end - 1e-6) {
        hi = Math.min(hi, other.startSec - end);
      } else {
        // Already overlapping (invariant broken elsewhere) — don't move at all
        // rather than make it worse.
        return { min: 0, max: 0 };
      }
    }
    min = Math.max(min, lo);
    max = Math.min(max, hi);
  }

  if (!any) return { min: 0, max: 0 };
  if (min === -Infinity) min = 0;
  if (max < min) return { min: 0, max: 0 };
  return { min, max };
}

/**
 * Returns the half-open `[min, max]` start-second window that a clip can occupy
 * on its track without overlapping any other clip on the same track. `min` is
 * the right edge of the nearest clip-to-the-left (or 0); `max` is the left edge
 * of the nearest clip-to-the-right minus this clip's duration (or +Infinity).
 *
 * The window is anchored to `baseStartSec` — i.e. we walk neighbours relative
 * to the position the clip is currently in. This means a drag can't "jump
 * over" a neighbour: as soon as proposedStart hits the neighbour's edge, the
 * clamp pins it there.
 */
export interface NoOverlapWindow {
  min: number;
  max: number;
}
export function clipNoOverlapWindow(
  movingClipId: string,
  trackId: string,
  durationSec: number,
  baseStartSec: number,
  allClips: Record<string, Clip>,
): NoOverlapWindow {
  let min = 0;
  let max = Infinity;
  const baseEnd = baseStartSec + durationSec;
  for (const other of Object.values(allClips)) {
    if (other.id === movingClipId) continue;
    if (other.trackId !== trackId) continue;
    const otherEnd = other.startSec + other.durationSec;
    if (otherEnd <= baseStartSec) {
      // Neighbour to the left — its right edge is our lower bound.
      if (otherEnd > min) min = otherEnd;
    } else if (other.startSec >= baseEnd) {
      // Neighbour to the right — its left edge minus our duration is our upper bound.
      const candidateMax = other.startSec - durationSec;
      if (candidateMax < max) max = candidateMax;
    } else {
      // Already-overlapping (shouldn't happen if invariant holds, but be safe).
      if (other.startSec < baseStartSec) {
        if (otherEnd > min) min = otherEnd;
      } else {
        const candidateMax = other.startSec - durationSec;
        if (candidateMax < max) max = candidateMax;
      }
    }
  }
  return { min, max };
}

/**
 * The empty stretch of `trackId` that `atSec` falls in, bounded by the clip
 * before it (or the timeline start) and the clip after it. Null when `atSec`
 * is inside a clip or there's no clip after it — nothing to close (#48).
 */
export function gapAt(
  trackId: string,
  atSec: number,
  allClips: Record<string, Clip>,
): { startSec: number; endSec: number } | null {
  let startSec = 0;
  let endSec = Infinity;
  for (const c of Object.values(allClips)) {
    if (c.trackId !== trackId) continue;
    const end = c.startSec + c.durationSec;
    if (c.startSec <= atSec && atSec < end) return null;
    if (end <= atSec) startSec = Math.max(startSec, end);
    else endSec = Math.min(endSec, c.startSec);
  }
  if (endSec === Infinity || endSec - startSec < 1e-6) return null;
  return { startSec, endSec };
}

/** Clamp a proposed startSec into the no-overlap window. */
export function clampClipStart(
  movingClipId: string,
  trackId: string,
  durationSec: number,
  baseStartSec: number,
  proposedStart: number,
  allClips: Record<string, Clip>,
): number {
  const w = clipNoOverlapWindow(movingClipId, trackId, durationSec, baseStartSec, allClips);
  if (w.max < w.min) return baseStartSec; // pathologically tight — don't move
  return Math.max(w.min, Math.min(w.max, proposedStart));
}
