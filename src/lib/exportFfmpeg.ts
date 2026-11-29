// Compiles the current editor state into an ffmpeg argv array that produces
// the rendered timeline as an mp4. The output is one big `-filter_complex`
// graph: video clips composited in z-order on a black canvas, text overlays
// drawn on top via `drawtext`, audio mixed via `amix`. Multi-track video
// audio respects per-media mute state.
//
// All `-i` inputs are added once per unique source path (videos, image files,
// audio files, and extracted per-stream audio for multi-track video media).

import type {
  AudioTrackInfo,
  Clip,
  MediaClip,
  MediaItem,
  ProjectMeta,
  TextClip,
  Track,
} from "@/types";

export type VideoCodec = "h264_nvenc" | "libx264";

export interface ExportOptions {
  width: number;
  height: number;
  fps: number;
  videoCodec: VideoCodec;
  /** Constant-quality target (CQ for NVENC, CRF for libx264). Lower = better. */
  cq: number;
  audioBitrateKbps: number;
  outputPath: string;
  /**
   * When the output's shape differs from the project's (e.g. a 16:9 stream
   * exported as a 9:16 Short): "fit" letterboxes with black bars (the default),
   * "fill" fills the frame and crops the sides (or top/bottom).
   */
  reframe?: "fit" | "fill";
  /** For "fill": which part of the frame to keep, 0 = left/top … 1 = right/bottom. */
  reframeFocus?: number;
  /** drawtext `fontfile=` value for a font key (see `fontKeyFor`); default: Windows fonts. */
  fontFile?: (key: FontKey) => string;
  /** libx264 speed preset; the browser export uses a faster one. Default "medium". */
  x264Preset?: string;
}

export interface CompiledExport {
  args: string[];
  totalDurationSec: number;
}

export interface ExportInputs {
  project: ProjectMeta;
  tracks: Track[];
  clips: Record<string, Clip>;
  media: MediaItem[];
}

const MIN_ENCODABLE_DUR = 0.05;

export function compileExport(input: ExportInputs, opts: ExportOptions): CompiledExport {
  const pa = input.project.width / Math.max(1, input.project.height);
  const oa = opts.width / Math.max(1, opts.height);
  if (opts.reframe !== "fill" || Math.abs(pa - oa) < 0.01) return compileTimeline(input, opts);

  // Fill: compose on a canvas with the PROJECT's shape that covers the output,
  // then crop the output out of it at the chosen focus.
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  const work =
    pa > oa
      ? { width: even(opts.height * pa), height: opts.height }
      : { width: opts.width, height: even(opts.width / pa) };
  const inner = compileTimeline(input, { ...opts, ...work });
  const focus = Math.min(1, Math.max(0, opts.reframeFocus ?? 0.5));
  const x = even((work.width - opts.width) * focus);
  const y = even((work.height - opts.height) * focus);

  const args = [...inner.args];
  const graphAt = args.indexOf("-filter_complex") + 1;
  const mapAt = args.indexOf("-map") + 1; // the first -map is the video
  const videoLabel = args[mapAt];
  args[graphAt] += `;${videoLabel}crop=${opts.width}:${opts.height}:${x}:${y}[reframed]`;
  args[mapAt] = "[reframed]";
  return { ...inner, args };
}

function compileTimeline(input: ExportInputs, opts: ExportOptions): CompiledExport {
  const { project, tracks, clips, media } = input;

  const totalDur = computeTotalDuration(clips);
  if (totalDur < MIN_ENCODABLE_DUR) {
    throw new Error("Timeline is empty — drop a clip onto a track first.");
  }

  // ── 1. Collect inputs. Each unique source path becomes one `-i`. ──
  const inputPaths: string[] = [];
  const mediaSrcInput = new Map<string, number>(); // mediaId → -i index (the video / image / audio file)
  const audioTrackInput = new Map<string, number>(); // `${mediaId}:${trackIndex}` → -i index

  const ensureSrcInput = (m: MediaItem) => {
    if (mediaSrcInput.has(m.id)) return;
    if (m.srcIsProxy) {
      throw new Error(
        `"${m.name}" is still downloading at full quality from your collaborator — you're editing on a low-quality preview copy. Export once the download finishes.`,
      );
    }
    mediaSrcInput.set(m.id, inputPaths.length);
    inputPaths.push(m.src);
  };
  const ensureTrackInput = (m: MediaItem, t: AudioTrackInfo) => {
    const key = `${m.id}:${t.index}`;
    if (audioTrackInput.has(key)) return;
    audioTrackInput.set(key, inputPaths.length);
    inputPaths.push(t.filepath);
  };

  for (const c of Object.values(clips)) {
    if (c.kind === "text") continue;
    const mc = c as MediaClip;
    const m = media.find((mm) => mm.id === mc.mediaId);
    if (!m) continue;
    ensureSrcInput(m);
    if (m.kind === "video" && m.audioTracks && m.audioTracks.length > 0) {
      for (const t of m.audioTracks) if (!t.muted && t.filepath) ensureTrackInput(m, t);
    }
  }

  // ── 2. Video composite. ──
  const parts: string[] = [];
  parts.push(
    `color=c=black:s=${opts.width}x${opts.height}:d=${totalDur.toFixed(3)}:r=${opts.fps}[bg0]`,
  );

  const videoClips = collectVideoClipsByZOrder(tracks, clips, media);
  let bgLabel = "bg0";
  let vCounter = 0;
  for (const { clip, media: m } of videoClips) {
    const inputIdx = mediaSrcInput.get(m.id);
    if (inputIdx === undefined) continue;
    const inLabel = `[${inputIdx}:v]`;
    const prepared = `vp${vCounter++}`;

    // Speed: grab `durationSec * speed` of source, then setpts/speed compresses
    // (or stretches) it to occupy durationSec on the timeline. Images ignore it.
    const speed = m.kind === "image" ? 1 : clip.speed ?? 1;
    const sourceSpan = clip.durationSec * speed;
    const head =
      m.kind === "image"
        ? `${inLabel}loop=loop=-1:size=1,trim=duration=${clip.durationSec.toFixed(3)}`
        : `${inLabel}trim=start=${clip.sourceInSec.toFixed(3)}:duration=${sourceSpan.toFixed(3)}`;

    // Crop trims a percentage off each edge of the *source* frame before the
    // aspect-fit scale below, matching the preview's clip-path (which trims the
    // same percentage off the rendered, already-fit box — equivalent since the
    // fit is a uniform scale). Skipped entirely when there's no crop so the
    // filter graph for uncropped clips (the vast majority) is unchanged.
    const cropFilter = cropFilterFor(clip.crop);

    // On-stage position/zoom/rotation. The preview positions a stage-sized box
    // at (xPct,yPct) with translate(-50%,-50%), then scales/rotates it about
    // its own center — reproduced here as: pad to canvas size (a stage-sized
    // box at the default position), zoom by resizing that whole box, rotate it
    // (transparent fill so corners stay see-through), then let `overlay`'s x/y
    // expressions center the (possibly resized) box at (xPct%, yPct%) of the
    // canvas. Every field goes through `transformTrack`, so a keyframed clip
    // animates here the way it does in the preview instead of silently
    // falling back to the clip's (default) base transform. `tilt` is still
    // dropped: the preview does it as a 3D rotateX under perspective, which
    // ffmpeg's 2D filters have no equivalent for.
    const scaleTrack = transformTrack(clip, "scale", 1);
    const rotationTrack = transformTrack(clip, "rotation", 0);
    const xTrack = transformTrack(clip, "xPct", 50);
    const yTrack = transformTrack(clip, "yPct", 50);
    // `t` inside these two filters is the clip's own stream time — the setpts
    // above zeroes it — which is the base a keyframe's tSec is measured from.
    const zoomFilter = zoomFilterFor(scaleTrack);
    const rotateFilter = rotateFilterFor(rotationTrack);
    // Opacity. `colorchannelmixer` has no yuva420p path, so leaving it in the
    // chain made ffmpeg convert every clip frame to argb and back around it —
    // an unaccelerated swscale round trip per frame per clip, on frames that
    // are 60% bigger in argb than in yuva420p. `lut` scales the alpha plane
    // in place instead (identical result to within rounding), and a clip at
    // full opacity needs no filter at all — which is what the graph emitted
    // `colorchannelmixer=aa=1.000` for, paying the whole round trip for a
    // no-op.
    const opacityFilter = clip.opacity < 0.999 ? `,lut=a=val*${clip.opacity.toFixed(3)}` : "";

    // Timeline placement. The obvious way to move a clip to its start time is
    // `setpts=PTS+start/TB`, but that leaves the overlay's second input with no
    // frames at all for the clip's first `startSec` seconds — and every overlay
    // in the chain then holds on to the composite frames it has already
    // produced while it waits for that first frame to arrive. Down a stack of
    // overlays those held frames pile up fast: a 20s / 4-clip 1080x1920 graph
    // peaked at ~8.7 GB, and a real Shorts project died on ffmpeg's -12
    // (ENOMEM) without ever emitting frame 0. Padding each clip's head with
    // transparent frames instead keeps every overlay fed from t=0, so nothing
    // queues — byte-identical output for ~13x less memory. `fps` goes first
    // because tpad derives the pad length from the link's frame rate, which
    // reads as 0 for sources that don't declare one (the pad would then be
    // silently dropped and the clip would render from t=0).
    const delayFilter =
      clip.startSec > 0.001
        ? `,fps=${opts.fps},tpad=start_duration=${clip.startSec.toFixed(3)}:start_mode=add:color=black@0`
        : "";

    // `overlay` is fed the composite, so its `t` is timeline time; shift it
    // back to clip-relative time so it lines up with the keyframes.
    const overlayTime = clipRelativeTime(clip.startSec);
    const overlayX = `(main_w*${pctExpr(xTrack, overlayTime)})-(overlay_w/2)`;
    const overlayY = `(main_h*${pctExpr(yTrack, overlayTime)})-(overlay_h/2)`;

    parts.push(
      `${head}${cropFilter ? `,${cropFilter}` : ""},setpts=(PTS-STARTPTS)/${speed.toFixed(6)},` +
        `scale=${opts.width}:${opts.height}:force_original_aspect_ratio=decrease,` +
        `pad=${opts.width}:${opts.height}:(ow-iw)/2:(oh-ih)/2:color=black@0,` +
        `format=yuva420p` +
        `${opacityFilter}${zoomFilter}${rotateFilter}${delayFilter}` +
        `[${prepared}]`,
    );

    const nextBg = `bg${vCounter}`;
    parts.push(
      `[${bgLabel}][${prepared}]overlay=x='${overlayX}':y='${overlayY}':enable='between(t,${clip.startSec.toFixed(3)},${(clip.startSec + clip.durationSec).toFixed(3)})'[${nextBg}]`,
    );
    bgLabel = nextBg;
  }

  // ── 3. Text overlays drawn on top of the video composite. ──
  const textClips: TextClip[] = (Object.values(clips).filter((c) => c.kind === "text") as TextClip[]).sort(
    (a, b) => a.startSec - b.startSec,
  );
  let lastVideoLabel = bgLabel;
  textClips.forEach((tc, i) => {
    const text = escapeDrawText(tc.text || " ");
    const colorArg = `${tc.color.replace(/^#/, "0x")}`;
    // Text clips carry keyframes too, and hit the same bug; `drawtext`
    // re-evaluates x/y every frame, so a keyframed text clip moves here too.
    const textTime = clipRelativeTime(tc.startSec);
    const xExpr = `(w*${pctExpr(transformTrack(tc, "xPct", 50), textTime)})-text_w/2`;
    const yExpr = `(h*${pctExpr(transformTrack(tc, "yPct", 50), textTime)})-text_h/2`;
    // Zoom applies to text the same way it does to video/image clips (a
    // multiplier on rendered size). Rotation/tilt aren't supported for text —
    // ffmpeg's drawtext filter has no rotation parameter — so they're left
    // out of the export for now (this matches drawtext's own limitation, not
    // an oversight for video/image clips above).
    // fontsize is fixed at filter init, so a text clip whose zoom is
    // keyframed renders at its opening size rather than animating — the
    // track's `initial` is that opening value.
    const fontsize = Math.max(
      8,
      Math.round(
        tc.fontSizePx *
          (opts.height / Math.max(1, project.height)) *
          transformTrack(tc, "scale", 1).initial,
      ),
    );
    const fontPath = (opts.fontFile ?? windowsFontFile)(fontKeyFor(tc.fontFamily));
    const newLabel = `txt${i + 1}`;
    parts.push(
      `[${lastVideoLabel}]drawtext=fontfile='${fontPath}':text='${text}':expansion=none:x='${xExpr}':y='${yExpr}':fontsize=${fontsize}:fontcolor=${colorArg}:shadowx=2:shadowy=2:shadowcolor=black@0.6:enable='between(t,${tc.startSec.toFixed(3)},${(tc.startSec + tc.durationSec).toFixed(3)})'[${newLabel}]`,
    );
    lastVideoLabel = newLabel;
  });

  // ── 4. Audio mix. ──
  const audioOutLabel = compileAudio({
    tracks,
    clips,
    media,
    parts,
    mediaSrcInput,
    audioTrackInput,
  });

  // ── 5. Codec + container args. ──
  const videoCodecArgs =
    opts.videoCodec === "h264_nvenc"
      ? ["-c:v", "h264_nvenc", "-preset", "p4", "-rc:v", "vbr", "-cq:v", String(opts.cq), "-b:v", "0"]
      : ["-c:v", "libx264", "-preset", opts.x264Preset ?? "medium", "-crf", String(opts.cq)];

  const audioCodecArgs = ["-c:a", "aac", "-b:a", `${opts.audioBitrateKbps}k`];

  const args: string[] = [];
  for (const path of inputPaths) {
    args.push("-i", path);
  }
  args.push("-filter_complex", parts.join(";"));
  args.push("-map", `[${lastVideoLabel}]`);
  if (audioOutLabel) {
    args.push("-map", audioOutLabel);
    args.push(...audioCodecArgs);
  } else {
    args.push("-an");
  }
  args.push(...videoCodecArgs);
  args.push("-r", String(opts.fps));
  args.push("-pix_fmt", "yuv420p");
  args.push("-movflags", "+faststart");
  args.push("-y", opts.outputPath);

  return { args, totalDurationSec: totalDur };
}

// ── Audio compiler ──

// Every clip chain is normalised to this before it is placed and mixed:
// `concat` needs both of its sides in one format, and `amix` needs all of its
// inputs to agree. 48 kHz is what the speed filter below already assumes (the
// norm for screen / Twitch captures). `rematrix_volume` cancels swresample's
// power-preserving -3 dB mono→stereo gain so a mono source (a mic track, most
// often) keeps the level it had back when the mix stayed mono; it does nothing
// to a stereo source, and only a surround one — which nothing in this app's
// world produces — would come out 3 dB hot.
const AUDIO_RATE = 48000;
const AUDIO_FORMAT = `aresample=${AUDIO_RATE}:ochl=stereo:osf=fltp:rematrix_volume=1.414214`;

/**
 * Moves a finished clip-audio chain to its place on the timeline, returning the
 * label to mix. `adelay` is the obvious filter for this, but it emits nothing
 * until its own first input frame arrives — and `amix` downstream cannot output
 * a single sample until *every* branch has handed it a frame. So one clip whose
 * audio sits late in a long source stalls the entire mix at t=0 while the video
 * composite runs ahead unthrottled, queueing the whole timeline's frames: an
 * 8-clip / 40s 1080x1920 export peaked at ~10 GB on that alone, and real
 * projects hit ffmpeg's -12 (ENOMEM). Concatenating onto a silent head instead
 * hands amix something from every branch immediately, so the graph advances in
 * timeline order and nothing queues (~770 MB for the same export).
 */
function placeOnTimeline(
  parts: string[],
  srcLabel: string,
  startSec: number,
  next: (p: string) => string,
): string {
  if (startSec <= 0.0005) return srcLabel;
  const silence = next("asil");
  const placed = next("apl");
  parts.push(`anullsrc=r=${AUDIO_RATE}:cl=stereo:d=${startSec.toFixed(3)}[${silence}]`);
  parts.push(`[${silence}][${srcLabel}]concat=n=2:v=0:a=1[${placed}]`);
  return placed;
}

interface AudioCompileCtx {
  tracks: Track[];
  clips: Record<string, Clip>;
  media: MediaItem[];
  parts: string[];
  mediaSrcInput: Map<string, number>;
  audioTrackInput: Map<string, number>;
}

function compileAudio(ctx: AudioCompileCtx): string | null {
  const { tracks, clips, media, parts, mediaSrcInput, audioTrackInput } = ctx;
  const audioOutLabels: string[] = [];
  let counter = 0;
  const next = (p: string) => `${p}${counter++}`;

  for (const c of Object.values(clips)) {
    if (c.kind === "text") continue;
    const mc = c as MediaClip;
    const m = media.find((mm) => mm.id === mc.mediaId);
    if (!m) continue;

    const track = tracks.find((t) => t.id === mc.trackId);
    if (track?.muted) continue;
    const effVolume = mc.volume * (track?.volume ?? 1);
    // A keyframed clip's static `volume` isn't what plays, so only a clip with
    // no keyframes can be dropped here for being silent.
    const hasVolumeKeyframes = (mc.volumeKeyframes?.length ?? 0) > 0;
    if (!hasVolumeKeyframes && effVolume <= 0) continue;

    const startSec = Math.max(0, mc.startSec);
    // Speed: trim `durationSec * speed` of source, then retime to durationSec.
    // Pitch preserved → atempo (sample-rate agnostic); pitch follows → asetrate
    // (tape effect; assumes 48 kHz, the norm for screen/Twitch captures).
    const speed = mc.speed ?? 1;
    const pitchPreserved = mc.pitchPreserved ?? true;
    const speedFilter =
      speed === 1
        ? ""
        : pitchPreserved
        ? atempoChain(speed)
        : `asetrate=${Math.round(AUDIO_RATE * speed)},aresample=${AUDIO_RATE}`;
    const trim =
      `atrim=start=${mc.sourceInSec.toFixed(3)}:duration=${(mc.durationSec * speed).toFixed(3)},asetpts=PTS-STARTPTS` +
      (speedFilter ? `,${speedFilter}` : "");
    // Volume keyframes animate the same way the transform ones do. `t` inside
    // this filter is clip-relative: the atrim/asetpts above zeroed the PTS, and
    // the timeline delay is added afterwards by placeOnTimeline.
    const volumeTrack = volumeTrackFor(mc);
    const volume =
      volumeTrack === null
        ? `volume=${effVolume.toFixed(3)}`
        : `volume='(${volumeTrack})*${(track?.volume ?? 1).toFixed(3)}':eval=frame`;

    if (m.kind === "image") continue;

    if (m.kind === "audio") {
      const inputIdx = mediaSrcInput.get(m.id);
      if (inputIdx === undefined) continue;
      const out = next("ac");
      parts.push(`[${inputIdx}:a]${trim},${volume},${AUDIO_FORMAT}[${out}]`);
      audioOutLabels.push(`[${placeOnTimeline(parts, out, startSec, next)}]`);
      continue;
    }

    // m.kind === "video"
    if (m.audioTracks && m.audioTracks.length > 0) {
      const clipMuted = mc.mutedTracks ?? [];
      const live = m.audioTracks.filter((t) => !t.muted && t.filepath && !clipMuted.includes(t.index));
      if (live.length === 0) continue; // all tracks muted on this clip/media

      const perTrack: string[] = [];
      for (const t of live) {
        const inputIdx = audioTrackInput.get(`${m.id}:${t.index}`);
        if (inputIdx === undefined) continue;
        const trimmed = next("at");
        parts.push(`[${inputIdx}:a]${trim}[${trimmed}]`);
        perTrack.push(`[${trimmed}]`);
      }
      if (perTrack.length === 0) continue;

      let mixedLabel: string;
      if (perTrack.length === 1) {
        // unwrap the [name] label so we can pass it directly into the next stage
        mixedLabel = perTrack[0].slice(1, -1);
      } else {
        mixedLabel = next("am");
        parts.push(
          `${perTrack.join("")}amix=inputs=${perTrack.length}:duration=longest:normalize=0[${mixedLabel}]`,
        );
      }
      const out = next("af");
      parts.push(`[${mixedLabel}]${volume},${AUDIO_FORMAT}[${out}]`);
      audioOutLabels.push(`[${placeOnTimeline(parts, out, startSec, next)}]`);
    } else {
      // Single-track muxed audio from the video file itself
      const inputIdx = mediaSrcInput.get(m.id);
      if (inputIdx === undefined) continue;
      const out = next("ac");
      parts.push(`[${inputIdx}:a]${trim},${volume},${AUDIO_FORMAT}[${out}]`);
      audioOutLabels.push(`[${placeOnTimeline(parts, out, startSec, next)}]`);
    }
  }

  if (audioOutLabels.length === 0) return null;
  if (audioOutLabels.length === 1) return audioOutLabels[0];

  const finalLabel = "aout";
  parts.push(
    `${audioOutLabels.join("")}amix=inputs=${audioOutLabels.length}:duration=longest:normalize=0[${finalLabel}]`,
  );
  return `[${finalLabel}]`;
}

// ── Helpers ──

// Builds the `crop=w:h:x:y` filter for a clip's crop percentages, or null when
// there's no crop (so callers can skip the comma-separated segment entirely).
// Percentages are trimmed off each edge of the *source* frame; each pair is
// clamped so the remaining width/height never hits zero (or goes negative),
// which ffmpeg would reject.
/**
 * One transform field (xPct / yPct / scale / rotation) across a clip's life,
 * in the form the filter graph needs it: a constant when it never changes,
 * otherwise an ffmpeg expression evaluated per frame.
 *
 * The preview draws every clip through `resolveTransform`, which interpolates
 * the clip's keyframes. The export used to read the clip's base xPct/yPct/
 * scale/rotation instead, and those two only agree while a clip has no
 * keyframes: the moment it has any, `setTransformAtPlayhead` writes into the
 * keyframe and leaves the base fields at their defaults. An image nudged into
 * place after a keyframe existed therefore exported centered at full
 * contain-fit size no matter where the preview showed it (#36). Reading the
 * keyframes here keeps export and preview in step.
 */
interface TransformTrack {
  /** The value, when it holds for the whole clip; null when it animates. */
  constant: number | null;
  /** The value at the clip's start — what a filter that can't animate gets. */
  initial: number;
  /** ffmpeg expression for the value at clip-relative time `timeExpr`. */
  expr: (timeExpr: string) => string;
  /** Largest magnitude the field reaches, for sizing the rotate canvas. */
  peakAbs: number;
}

/** Below this, two transform values are the same value. */
const TRANSFORM_EPSILON = 1e-4;

function transformTrack(
  clip: MediaClip | TextClip,
  field: "xPct" | "yPct" | "scale" | "rotation",
  fallback: number,
): TransformTrack {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
  const constantTrack = (v: number): TransformTrack => ({
    constant: v,
    initial: v,
    expr: () => v.toFixed(4),
    peakAbs: Math.abs(v),
  });

  const kfs = clip.keyframes;
  if (!kfs || kfs.length === 0) return constantTrack(num(clip[field]));

  const pts = kfs.map((k) => ({ t: k.tSec, v: num(k[field]) })).sort((a, b) => a.t - b.t);
  const values = pts.map((p) => p.v);
  if (Math.max(...values) - Math.min(...values) < TRANSFORM_EPSILON) return constantTrack(values[0]);

  return {
    constant: null,
    initial: values[0],
    // `resolveTransform` holds the first/last keyframe's value outside their
    // range and interpolates linearly between them. `clip()` per segment
    // reproduces the hold at both ends, and the nested `if`s select the
    // segment the playhead is in.
    expr: (timeExpr) => {
      let out = values[values.length - 1].toFixed(4);
      for (let i = pts.length - 2; i >= 0; i--) {
        const a = pts[i];
        const b = pts[i + 1];
        const span = Math.max(1e-6, b.t - a.t);
        const held = `clip(${timeExpr},${a.t.toFixed(3)},${b.t.toFixed(3)})`;
        const seg = `(${a.v.toFixed(4)}+(${(b.v - a.v).toFixed(4)})*(${held}-${a.t.toFixed(3)})/${span.toFixed(6)})`;
        out = `if(lt(${timeExpr},${b.t.toFixed(3)}),${seg},${out})`;
      }
      return out;
    },
    peakAbs: Math.max(...values.map((v) => Math.abs(v))),
  };
}

/**
 * A clip's volume as an ffmpeg expression in clip-relative `t`, or null when it
 * isn't keyframed (the caller then emits a plain constant). Reuses the same
 * clamp-and-lerp shape as the transform tracks so export matches `resolveVolume`.
 */
function volumeTrackFor(clip: MediaClip): string | null {
  const kfs = clip.volumeKeyframes;
  if (!kfs || kfs.length === 0) return null;
  const pts = [...kfs].sort((a, b) => a.tSec - b.tSec);
  const values = pts.map((p) => Math.max(0, p.volume));
  if (values.length === 1) return values[0].toFixed(4);
  if (Math.max(...values) - Math.min(...values) < TRANSFORM_EPSILON) {
    return values[0].toFixed(4);
  }
  let out = values[values.length - 1].toFixed(4);
  for (let i = pts.length - 2; i >= 0; i--) {
    const aT = pts[i].tSec;
    const bT = pts[i + 1].tSec;
    const span = Math.max(1e-6, bT - aT);
    const held = `clip(t,${aT.toFixed(3)},${bT.toFixed(3)})`;
    const seg = `(${values[i].toFixed(4)}+(${(values[i + 1] - values[i]).toFixed(4)})*(${held}-${aT.toFixed(3)})/${span.toFixed(6)})`;
    out = `if(lt(t,${bT.toFixed(3)}),${seg},${out})`;
  }
  return out;
}

/** Clip-relative time, for filters whose `t` is composite/timeline time. */
function clipRelativeTime(startSec: number): string {
  return startSec > 0.001 ? `(t-${startSec.toFixed(3)})` : "t";
}

/** A 0..100 percentage track as the 0..1 multiplier an x/y expression wants. */
function pctExpr(track: TransformTrack, timeExpr: string): string {
  if (track.constant !== null) return (track.constant / 100).toFixed(4);
  return `((${track.expr(timeExpr)})/100)`;
}

/** Zoom: resizes the whole padded, stage-sized box about its center. */
function zoomFilterFor(track: TransformTrack): string {
  if (track.constant !== null) {
    return Math.abs(track.constant - 1) > 1e-3
      ? `,scale=iw*${track.constant.toFixed(4)}:ih*${track.constant.toFixed(4)}`
      : "";
  }
  // `eval=frame` re-runs the expressions every frame. Both dimensions are
  // rounded to even numbers because the clip is yuva420p by this point and
  // chroma subsampling needs them divisible by 2.
  const e = track.expr("t");
  return `,scale=w='max(2,trunc(iw*(${e})/2)*2)':h='max(2,trunc(ih*(${e})/2)*2)':eval=frame`;
}

/** Rotation about the box's center, with transparent corners. */
function rotateFilterFor(track: TransformTrack): string {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  if (track.constant !== null) {
    if (Math.abs(track.constant) <= 1e-3) return "";
    const rad = toRad(track.constant).toFixed(6);
    return `,rotate=${rad}:c=black@0:ow=rotw(${rad}):oh=roth(${rad})`;
  }
  // `rotate` already re-evaluates its angle per frame, but ow/oh are sized
  // once — so size them for the widest angle the clip ever reaches, or the
  // frame would be cropped at the extremes of the animation.
  const peak = toRad(track.peakAbs).toFixed(6);
  return `,rotate=a='(${track.expr("t")})*PI/180':c=black@0:ow=rotw(${peak}):oh=roth(${peak})`;
}

function cropFilterFor(crop: MediaClip["crop"] | undefined): string | null {
  if (!crop) return null;
  const clampPct = (v: number) => Math.max(0, Math.min(99, v || 0));
  let left = clampPct(crop.left);
  let right = clampPct(crop.right);
  let top = clampPct(crop.top);
  let bottom = clampPct(crop.bottom);
  if (left + right >= 100) {
    const scale = 99 / (left + right);
    left *= scale;
    right *= scale;
  }
  if (top + bottom >= 100) {
    const scale = 99 / (top + bottom);
    top *= scale;
    bottom *= scale;
  }
  if (left === 0 && right === 0 && top === 0 && bottom === 0) return null;
  const w = (1 - (left + right) / 100).toFixed(4);
  const h = (1 - (top + bottom) / 100).toFixed(4);
  const x = (left / 100).toFixed(4);
  const y = (top / 100).toFixed(4);
  return `crop=iw*${w}:ih*${h}:iw*${x}:ih*${y}`;
}

// atempo only accepts factors in [0.5, 2.0]; chain it to reach any speed while
// preserving pitch (e.g. 4× = atempo=2,atempo=2; 0.25× = atempo=0.5,atempo=0.5).
function atempoChain(speed: number): string {
  let s = speed;
  const parts: string[] = [];
  while (s > 2.0 + 1e-9) {
    parts.push("atempo=2.0");
    s /= 2.0;
  }
  while (s < 0.5 - 1e-9) {
    parts.push("atempo=0.5");
    s /= 0.5;
  }
  parts.push(`atempo=${s.toFixed(6)}`);
  return parts.join(",");
}

function computeTotalDuration(clips: Record<string, Clip>): number {
  let max = 0;
  for (const c of Object.values(clips)) {
    const end = c.startSec + c.durationSec;
    if (end > max) max = end;
  }
  return max;
}

interface OrderedVideoClip {
  clip: MediaClip;
  media: MediaItem;
}

function collectVideoClipsByZOrder(
  tracks: Track[],
  clips: Record<string, Clip>,
  media: MediaItem[],
): OrderedVideoClip[] {
  // Lower zIndex = drawn first (bottom). Then within a track, earlier-start first.
  // Video and image tracks share one compositing stack (#50).
  const videoTracks = tracks.filter((t) => t.kind === "video" || t.kind === "image").sort((a, b) => a.zIndex - b.zIndex);
  const out: OrderedVideoClip[] = [];
  for (const tr of videoTracks) {
    const ordered = tr.clipIds
      .map((id) => clips[id])
      .filter((c): c is Clip => Boolean(c) && c.kind !== "text" && c.kind !== "audio")
      .sort((a, b) => a.startSec - b.startSec);
    for (const c of ordered) {
      const mc = c as MediaClip;
      const m = media.find((mm) => mm.id === mc.mediaId);
      if (!m) continue;
      out.push({ clip: mc, media: m });
    }
  }
  return out;
}

// Escape user text for a drawtext `text='...'` value. The value sits inside a
// graph-level single-quoted string and the filter carries `:expansion=none`.
// All rules verified against the bundled ffmpeg 8.1:
//   \  → \\   drawtext strips one backslash level.
//   '  → ’    A literal ASCII apostrophe CANNOT survive inside a single-quoted
//             drawtext value: no escaping renders it — it either closes the
//             quote (corrupting quote parity for the *rest* of the graph, so a
//             later `enable='between(t,49.758,…)'` loses its quotes and ffmpeg
//             reads `49.758` as a filter name → "No such filter"), or draws
//             nothing. So map it to a typographic apostrophe, which renders.
//   :  → \:   colon separates filter options even inside single quotes.
//   %  → \%   percent begins a %{…} expansion; escape it (needs expansion=none).
//   newline → a real "\n"; drawtext renders it as a line break.
function escapeDrawText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "’")
    .replace(/:/g, "\\:")
    .replace(/%/g, "\\%")
    .replace(/\r?\n/g, "\n");
}

/** The fonts text clips can use, by the editor's font-family stacks. */
export type FontKey = "arial" | "impact" | "comic" | "trebuc" | "times" | "georgia" | "cour";

// drawtext can't parse CSS family stacks; it wants a `fontfile=` path.
export function fontKeyFor(family: string): FontKey {
  const f = (family || "").toLowerCase();
  if (f.includes("impact")) return "impact";
  if (f.includes("comic")) return "comic";
  if (f.includes("trebuc")) return "trebuc";
  if (f.includes("times")) return "times";
  if (f.includes("georgia")) return "georgia";
  if (f.includes("courier")) return "cour";
  return "arial"; // Inter / Helvetica / system → Arial fallback
}

// Absolute Windows font path. The colon in `C:` needs to be escaped inside a
// filter argument.
function windowsFontFile(key: FontKey): string {
  return `C\\:/Windows/Fonts/${key}.ttf`;
}

// ── Preset library ──

export interface ExportPreset {
  id: string;
  label: string;
  width: number;
  height: number;
  fps: number;
  cq: number;
  audioBitrateKbps: number;
}

export const EXPORT_PRESETS: ExportPreset[] = [
  { id: "1080p60", label: "1080p · 60 fps", width: 1920, height: 1080, fps: 60, cq: 21, audioBitrateKbps: 192 },
  { id: "1080p30", label: "1080p · 30 fps", width: 1920, height: 1080, fps: 30, cq: 21, audioBitrateKbps: 192 },
  { id: "shorts60", label: "Shorts 9:16 · 60 fps", width: 1080, height: 1920, fps: 60, cq: 21, audioBitrateKbps: 192 },
  { id: "shorts30", label: "Shorts 9:16 · 30 fps", width: 1080, height: 1920, fps: 30, cq: 21, audioBitrateKbps: 192 },
  { id: "720p60",  label: "720p · 60 fps",  width: 1280, height: 720,  fps: 60, cq: 22, audioBitrateKbps: 160 },
  { id: "720p30",  label: "720p · 30 fps",  width: 1280, height: 720,  fps: 30, cq: 22, audioBitrateKbps: 160 },
];

export function defaultPresetForAspect(aspect: ProjectMeta["aspectRatio"]): ExportPreset {
  // 16:9 → 1920x1080; 9:16 → 1080x1920; etc. For now we just use 1080p30 for 16:9
  // and let the user adjust dimensions in Custom for other aspects.
  if (aspect === "9:16") {
    return { id: "9x16-1080p30", label: "1080×1920 · 30 fps", width: 1080, height: 1920, fps: 30, cq: 21, audioBitrateKbps: 192 };
  }
  if (aspect === "1:1") {
    return { id: "1x1-1080p30", label: "1080×1080 · 30 fps", width: 1080, height: 1080, fps: 30, cq: 21, audioBitrateKbps: 192 };
  }
  return EXPORT_PRESETS[1]; // 1080p30
}
