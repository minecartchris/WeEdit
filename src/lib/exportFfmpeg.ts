// Compiles the current editor state into an ffmpeg argv array that produces
// the rendered timeline as an mp4. The output is one big `-filter_complex`
// graph: video clips composited in z-order on a black canvas, text overlays
// drawn on top via `drawtext`, audio mixed via `amix`. Multi-track video
// audio respects per-media mute state.
//
// Images, audio files and extracted per-stream audio are added once per unique
// source path. Each video clip gets its own `-i` that seeks straight to the
// clip (see `ensureClipInput`).

import {
  layerOrder,
  resolveOpacity,
  resolveSpeed,
  sourceOffsetAt,
  sourceSpan,
  speedKnots,
} from "@/lib/clips";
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
  /**
   * Decode video clips on the NVIDIA GPU (`-hwaccel cuda`) and resize them
   * there. A source the GPU can't handle fails the run; the segmented export
   * retries that chunk with this off.
   */
  gpuDecode?: boolean;
  /** Which streams to render (default both). */
  streams?: "both" | "video" | "audio";
  /** Length of the render; defaults to the end of the last clip. */
  durationSec?: number;
  /**
   * One input per source file, cut with `trim` (decodes from the file's
   * start), instead of one seeked input per clip. Slower, but a single
   * decoder per file: the browser export runs in a few GB of wasm memory and
   * can't hold a decoder for every clip.
   */
  shareInputs?: boolean;
  /**
   * Audio codec. "pcm" (with a `.wav` output) is for export chunks:
   * lossless, sample-exact chunks that join without gaps and are encoded to
   * AAC once. Default "aac".
   */
  audioCodec?: "aac" | "pcm";
  /** Always output an audio stream (silence when nothing plays), so every chunk has one. */
  forceAudio?: boolean;
}

export interface CompiledExport {
  args: string[];
  totalDurationSec: number;
  /** False when nothing on the timeline makes sound. */
  hasAudio: boolean;
}

/**
 * Most clip inputs decoded on the GPU in one ffmpeg run. Every decoder opens
 * when the run starts and each NVDEC session holds its own frame pool in VRAM
 * (~100 MB at 1080p), so a long, busy graph could otherwise fill an 8 GB card.
 * Any further clips decode on the CPU.
 */
const GPU_DECODE_MAX_INPUTS = 8;

/** Widest source range one shared audio input covers (see the audio mix). */
const AUDIO_GROUP_SPAN_SEC = 120;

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
  if (opts.reframe !== "fill" || opts.streams === "audio" || Math.abs(pa - oa) < 0.01) {
    return compileTimeline(input, opts);
  }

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

  const wantAudio = opts.streams !== "video";
  const wantVideo = opts.streams !== "audio";
  const totalDur = opts.durationSec ?? computeTotalDuration(clips);
  if (totalDur < MIN_ENCODABLE_DUR) {
    throw new Error("Timeline is empty — drop a clip onto a track first.");
  }

  // ── 1. Collect inputs. Each unique source path becomes one `-i`. ──
  const inputs: Array<{ path: string; pre: string[] }> = [];
  const mediaSrcInput = new Map<string, number>(); // mediaId → -i index (the video / image / audio file)
  const audioTrackInput = new Map<string, number>(); // `${mediaId}:${trackIndex}` → -i index

  const ensureSrcInput = (m: MediaItem) => {
    if (mediaSrcInput.has(m.id)) return;
    if (m.srcIsProxy) {
      throw new Error(
        `"${m.name}" is still downloading at full quality from your collaborator — you're editing on a low-quality preview copy. Export once the download finishes.`,
      );
    }
    mediaSrcInput.set(m.id, inputs.length);
    inputs.push({ path: m.src, pre: [] });
  };
  const ensureTrackInput = (m: MediaItem, t: AudioTrackInfo) => {
    const key = `${m.id}:${t.index}`;
    if (audioTrackInput.has(key)) return;
    audioTrackInput.set(key, inputs.length);
    inputs.push({ path: t.filepath, pre: [] });
  };

  // One input per video clip, opened at the clip's source in-point with `-ss`
  // and cut to its length with `-t`. Sharing one input per file and cutting
  // with `trim=start=` instead meant ffmpeg decoded every frame from the start
  // of the file and threw away everything outside the clips: a 33-minute edit
  // of a 2.6-hour stream VOD decoded all 2.6 hours on the CPU, which kept the
  // export slow and left NVENC waiting for frames. Input seeking jumps to the
  // nearest keyframe and decodes only from there.
  // Keyed by source range, so clips showing the same range (a duplicated
  // layer, say) share one decoder.
  const clipInput = new Map<string, number>(); // `${mediaId}|${in}|${span}` → -i index
  const gpuFramesInputs = new Set<number>(); // inputs whose frames stay in GPU memory
  let gpuInputs = 0;
  const seekedInputs = new Set<number>();
  const ensureClipInput = (clip: MediaClip, m: MediaItem, forVideo = false): number => {
    if (opts.shareInputs) {
      ensureSrcInput(m);
      return mediaSrcInput.get(m.id)!;
    }
    const span = sourceSpan(clip);
    const key = `${m.id}|${clip.sourceInSec.toFixed(3)}|${span.toFixed(3)}`;
    const known = clipInput.get(key);
    if (known !== undefined) return known;
    if (m.srcIsProxy) {
      throw new Error(
        `"${m.name}" is still downloading at full quality from your collaborator — you're editing on a low-quality preview copy. Export once the download finishes.`,
      );
    }
    const pre: string[] = [];
    // Only for clips whose picture is used; ffmpeg leaves the video stream of
    // an input used just for its audio undecoded.
    if (opts.gpuDecode && forVideo && gpuInputs < GPU_DECODE_MAX_INPUTS) {
      pre.push("-hwaccel", "cuda");
      // Keep decoded frames on the GPU when the chain can resize them there
      // (see the video composite): copying every full-size source frame into
      // system memory was most of the export's remaining CPU time.
      if (m.width && m.height) {
        pre.push("-hwaccel_output_format", "cuda");
        gpuFramesInputs.add(inputs.length);
      }
      gpuInputs++;
    }
    if (clip.sourceInSec > 0.0005) pre.push("-ss", clip.sourceInSec.toFixed(3));
    // A little slack past the end; the exact cut is the trim in the graph.
    pre.push("-t", (span + 0.5).toFixed(3));
    const idx = inputs.length;
    inputs.push({ path: m.src, pre });
    clipInput.set(key, idx);
    seekedInputs.add(idx);
    return idx;
  };

  for (const c of Object.values(clips)) {
    if (c.kind === "text") continue;
    const mc = c as MediaClip;
    const m = media.find((mm) => mm.id === mc.mediaId);
    if (!m) continue;
    if (m.kind === "image" ? wantVideo : m.kind === "audio" && wantAudio) ensureSrcInput(m);
    // Seeked clip inputs read a video's separate audio streams straight from
    // the file; shared inputs use the extracted per-stream files when there
    // are any.
    if (opts.shareInputs && wantAudio && m.kind === "video" && m.audioTracks && m.audioTracks.length > 0) {
      for (const t of m.audioTracks) if (!t.muted && t.filepath) ensureTrackInput(m, t);
    }
  }

  // ── 2. Video composite. ──
  const parts: string[] = [];
  if (wantVideo) {
    parts.push(`color=c=black:s=${opts.width}x${opts.height}:d=${totalDur.toFixed(3)}:r=${opts.fps}[bg0]`);
  }

  const layers = wantVideo ? collectLayers(tracks, clips, media) : [];
  let bgLabel = "bg0";
  let vCounter = 0;
  let tCounter = 0;
  for (const layer of layers) {
    if ("text" in layer) {
      drawText(layer.text);
      continue;
    }
    const { clip, media: m } = layer;
    const inputIdx = m.kind === "video" ? ensureClipInput(clip, m, true) : mediaSrcInput.get(m.id);
    if (inputIdx === undefined) continue;
    const inLabel = `[${inputIdx}:v]`;
    const prepared = `vp${vCounter++}`;

    // Speed: grab the source the clip covers, then setpts compresses (or
    // stretches) it to occupy durationSec on the timeline. Images ignore it.
    const span = sourceSpan(clip);
    const head =
      m.kind === "image"
        ? `${inLabel}loop=loop=-1:size=1,trim=duration=${clip.durationSec.toFixed(3)}`
        : seekedInputs.has(inputIdx)
        ? `${inLabel}trim=duration=${span.toFixed(3)}` // the input already starts at sourceInSec
        : `${inLabel}trim=start=${clip.sourceInSec.toFixed(3)}:duration=${span.toFixed(3)}`;

    // Crop hides a percentage of each edge of the stage-sized box, like the
    // preview's clip-path on the (object-contain) media element. It used to
    // crop the source before the fit, which then blew the remaining strip up
    // to fill the frame: a cropped image exported bigger and in the wrong
    // place (#65).
    const boxCrop = cropBoxFilterFor(clip.crop, opts.width, opts.height);

    // On-stage position/zoom/rotation. The preview positions a stage-sized box
    // at (xPct,yPct) with translate(-50%,-50%), then scales/rotates it about
    // its own center — reproduced here as: pad to canvas size (a stage-sized
    // box at the default position), zoom by resizing that whole box, rotate it
    // (transparent fill so corners stay see-through), then let `overlay`'s x/y
    // expressions center the (possibly resized) box at (xPct%, yPct%) of the
    // canvas. Every field goes through `transformTrack`, so a keyframed clip
    // animates here the way it does in the preview instead of silently
    // falling back to the clip's (default) base transform.
    const tracksOf = transformTracks(clip);
    const { scale: scaleTrack, rotation: rotationTrack, xPct: xTrack, yPct: yTrack } = tracksOf;
    // Tilt is a 3D rotateX under perspective, which no 2D filter can do: a
    // tilted clip gets the whole preview transform as one `perspective` warp
    // instead (#65).
    const tilted = isTilted(tracksOf);
    // `t` inside these two filters is the clip's own stream time — the setpts
    // above zeroes it — which is the base a keyframe's tSec is measured from.
    const placed = tilted
      ? perspectivePlacement(tracksOf, opts.width, opts.height, opts.width, opts.height, opts.fps)
      : null;
    const zoomFilter = placed ? `,fps=${opts.fps}${placed.filter}` : zoomFilterFor(scaleTrack);
    const rotateFilter = placed ? "" : rotateFilterFor(rotationTrack);
    // Opacity. `colorchannelmixer` has no yuva420p path, so leaving it in the
    // chain made ffmpeg convert every clip frame to argb and back around it —
    // an unaccelerated swscale round trip per frame per clip, on frames that
    // are 60% bigger in argb than in yuva420p. `lut` scales the alpha plane
    // in place instead (identical result to within rounding), and a clip at
    // full opacity needs no filter at all — which is what the graph emitted
    // `colorchannelmixer=aa=1.000` for, paying the whole round trip for a
    // no-op.
    // Keyframed opacity is the exception: only colorchannelmixer takes a new
    // value every frame, so those clips do pay for the round trip.
    const opacityTrack = transformTrack(clip, "opacity", clip.opacity);
    const opacityFilter =
      opacityTrack.constant === null
        ? animatedOpacityFilter(clip, `op${vCounter}`, opts.fps)
        : opacityTrack.constant < 0.999
        ? `,lut=a=val*${opacityTrack.constant.toFixed(3)}`
        : "";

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
    // The padding repeats the clip's first frame (`clone`, a reference, not
    // a copy) rather than painting new transparent frames: the overlay below
    // is disabled until the clip starts, so the pad frames are never drawn,
    // and painting a full-size frame per output frame per waiting clip was
    // the biggest cost in chunks with many clips (~30% of their run time).
    const delayFilter =
      clip.startSec > 0.001
        ? `,fps=${opts.fps},tpad=start_duration=${clip.startSec.toFixed(3)}:start_mode=clone`
        : "";

    // `overlay` is fed the composite, so its `t` is timeline time; shift it
    // back to clip-relative time so it lines up with the keyframes.
    const overlayTime = clipRelativeTime(clip.startSec);
    const overlayX = placed ? placed.overlayX : `(main_w*${pctExpr(xTrack, overlayTime)})-(overlay_w/2)`;
    const overlayY = placed ? placed.overlayY : `(main_h*${pctExpr(yTrack, overlayTime)})-(overlay_h/2)`;

    parts.push(
      `${head},${m.kind === "image" ? "setpts=PTS-STARTPTS" : retimeVideo(clip)},` +
        (gpuFramesInputs.has(inputIdx) && m.width && m.height
          ? // Drop to the output rate and fit to the canvas on the GPU, then
            // copy only those frames down for the CPU compositing below.
            `fps=${opts.fps},scale_cuda=${fitDims(m.width, m.height, opts.width, opts.height)}:format=nv12,hwdownload,format=nv12,`
          : `scale=${opts.width}:${opts.height}:force_original_aspect_ratio=decrease,`) +
        `pad=${opts.width}:${opts.height}:(ow-iw)/2:(oh-ih)/2:color=black@0,` +
        `format=yuva420p${boxCrop}` +
        `${opacityFilter}${zoomFilter}${rotateFilter}${delayFilter}` +
        `[${prepared}]`,
    );

    const nextBg = `bg${vCounter}`;
    parts.push(
      `[${bgLabel}][${prepared}]overlay=x='${overlayX}':y='${overlayY}':enable='between(t,${clip.startSec.toFixed(3)},${(clip.startSec + clip.durationSec).toFixed(3)})'[${nextBg}]`,
    );
    bgLabel = nextBg;
  }

  // ── 3. Text, drawn onto whatever the layers below it have composed. ──
  function drawText(tc: TextClip) {
    const i = tCounter++;
    const text = escapeDrawText(tc.text || " ");
    const colorArg = `${tc.color.replace(/^#/, "0x")}`;
    // Text clips carry keyframes too, and hit the same bug; `drawtext`
    // re-evaluates x/y every frame, so a keyframed text clip moves here too.
    const textTime = clipRelativeTime(tc.startSec);
    const xExpr = `(w*${pctExpr(transformTrack(tc, "xPct", 50), textTime)})-text_w/2`;
    const yExpr = `(h*${pctExpr(transformTrack(tc, "yPct", 50), textTime)})${textBaselineShift(tc.text)}`;
    const fontPath = (opts.fontFile ?? windowsFontFile)(fontKeyFor(tc.fontFamily));
    const newLabel = `txt${i + 1}`;
    const baseSize = tc.fontSizePx * (opts.height / Math.max(1, project.height));
    const enable = `enable='between(t,${tc.startSec.toFixed(3)},${(tc.startSec + tc.durationSec).toFixed(3)})'`;
    const tt = transformTracks(tc);
    const rotated = tt.rotation.constant === null || Math.abs(tt.rotation.constant) > 1e-3;
    if (rotated || isTilted(tt) || tt.scale.constant === null) {
      // drawtext can't rotate, tilt or animate its size, so draw the text
      // unscaled at the centre of a transparent stage-sized layer and give
      // that layer the preview's full transform (#65).
      const box = measureText(tc.text || " ", tc.fontFamily, baseSize);
      const p = perspectivePlacement(tt, opts.width, opts.height, box.width, box.height, opts.fps);
      const delay =
        tc.startSec > 0.001 ? `,tpad=start_duration=${tc.startSec.toFixed(3)}:start_mode=clone` : "";
      parts.push(
        `color=c=black@0:s=${opts.width}x${opts.height}:r=${opts.fps}:d=${tc.durationSec.toFixed(3)},format=yuva420p,` +
          `drawtext=fontfile='${fontPath}':text='${text}':expansion=none:x='(w-text_w)/2':y='h/2${textBaselineShift(tc.text)}':fontsize=${Math.max(8, Math.round(baseSize))}:fontcolor=${colorArg}:shadowx=2:shadowy=2:shadowcolor=black@0.6` +
          `${p.filter}${delay}[tl${i + 1}]`,
        `[${bgLabel}][tl${i + 1}]overlay=x='${p.overlayX}':y='${p.overlayY}':${enable}[${newLabel}]`,
      );
      bgLabel = newLabel;
      return;
    }
    const fontsize = Math.max(8, Math.round(baseSize * tt.scale.initial));
    parts.push(
      `[${bgLabel}]drawtext=fontfile='${fontPath}':text='${text}':expansion=none:x='${xExpr}':y='${yExpr}':fontsize=${fontsize}:fontcolor=${colorArg}:shadowx=2:shadowy=2:shadowcolor=black@0.6:enable='between(t,${tc.startSec.toFixed(3)},${(tc.startSec + tc.durationSec).toFixed(3)})'[${newLabel}]`,
    );
    bgLabel = newLabel;
  }

  // ── 4. Audio mix. ──
  // A video's sound is read through audio-only inputs shared by every clip
  // whose source range lies close to the others' (one seek, one demuxer):
  // VOD audio tracks are usually cut separately from the picture, and an
  // input per clip on a long MP4 cost ~80 MB of sample index each. Audio
  // frames are small, so clips waiting on a shared input buffer little.
  const audioAt = new Map<string, { idx: number; startSec: number }>(); // clip id → input + trim start
  if (wantAudio && !opts.shareInputs) {
    const byMedia = new Map<string, { clip: MediaClip; m: MediaItem; from: number; to: number }[]>();
    for (const c of Object.values(clips)) {
      if (c.kind === "text") continue;
      const mc = c as MediaClip;
      const m = media.find((mm) => mm.id === mc.mediaId);
      if (!m || !readsVideoAudio(mc, m, tracks)) continue;
      const from = mc.sourceInSec;
      const list = byMedia.get(m.id) ?? [];
      list.push({ clip: mc, m, from, to: from + sourceSpan(mc) });
      byMedia.set(m.id, list);
    }
    for (const list of byMedia.values()) {
      list.sort((a, b) => a.from - b.from);
      let group: typeof list = [];
      const flush = () => {
        if (group.length === 0) return;
        const start = group[0].from;
        const end = Math.max(...group.map((g) => g.to));
        const pre: string[] = [];
        if (start > 0.0005) pre.push("-ss", start.toFixed(3));
        pre.push("-t", (end - start + 0.5).toFixed(3));
        const idx = inputs.length;
        inputs.push({ path: group[0].m.src, pre });
        for (const g of group) audioAt.set(g.clip.id, { idx, startSec: g.from - start });
        group = [];
      };
      for (const r of list) {
        if (group.length > 0 && r.to - group[0].from > AUDIO_GROUP_SPAN_SEC) flush();
        group.push(r);
      }
      flush();
    }
  }
  let audioOutLabel = !wantAudio ? null : compileAudio({
    tracks,
    clips,
    media,
    parts,
    mediaSrcInput,
    audioTrackInput,
    clipAudio: (clip) => {
      const grouped = audioAt.get(clip.id);
      if (grouped) return grouped;
      const m = media.find((mm) => mm.id === clip.mediaId);
      if (!m) return undefined;
      const idx = ensureClipInput(clip, m);
      return { idx, startSec: seekedInputs.has(idx) ? 0 : clip.sourceInSec };
    },
  });

  if (wantAudio && opts.durationSec !== undefined) {
    // A fixed-length render (an export chunk) needs audio exactly that long,
    // so the chunks join back to back with no gap or overlap.
    const d = opts.durationSec.toFixed(6);
    if (audioOutLabel) {
      parts.push(`${audioOutLabel}apad=whole_dur=${d}[apadded]`);
      audioOutLabel = "[apadded]";
    } else if (opts.forceAudio) {
      parts.push(`anullsrc=r=${AUDIO_RATE}:cl=stereo:d=${d}[asilent]`);
      audioOutLabel = "[asilent]";
    }
  }

  // ── 5. Codec + container args. ──
  const videoCodecArgs =
    opts.videoCodec === "h264_nvenc"
      ? ["-c:v", "h264_nvenc", "-preset", "p4", "-rc:v", "vbr", "-cq:v", String(opts.cq), "-b:v", "0"]
      : ["-c:v", "libx264", "-preset", opts.x264Preset ?? "medium", "-crf", String(opts.cq)];

  const audioCodecArgs =
    opts.audioCodec === "pcm" ? ["-c:a", "pcm_s16le"] : ["-c:a", "aac", "-b:a", `${opts.audioBitrateKbps}k`];

  const args: string[] = [];
  for (const input of inputs) {
    args.push(...input.pre, "-i", input.path);
  }
  if (!wantVideo) {
    if (!audioOutLabel) return { args: [], totalDurationSec: totalDur, hasAudio: false };
    args.push("-filter_complex", parts.join(";"), "-map", audioOutLabel, ...audioCodecArgs, "-vn");
    if (opts.durationSec !== undefined) args.push("-t", totalDur.toFixed(6));
    args.push("-y", opts.outputPath);
    return { args, totalDurationSec: totalDur, hasAudio: true };
  }
  args.push("-filter_complex", parts.join(";"));
  args.push("-map", `[${bgLabel}]`);
  if (audioOutLabel) {
    args.push("-map", audioOutLabel);
    args.push(...audioCodecArgs);
  } else {
    args.push("-an");
  }
  args.push(...videoCodecArgs);
  args.push("-r", String(opts.fps));
  args.push("-pix_fmt", "yuv420p");
  if (opts.durationSec !== undefined) args.push("-t", totalDur.toFixed(6));
  // Not for chunks (fixed length): they're joined, and the rewrite costs time.
  if (opts.durationSec === undefined && /\.(mp4|m4v|mov)$/i.test(opts.outputPath)) {
    args.push("-movflags", "+faststart");
  }
  args.push("-y", opts.outputPath);

  return { args, totalDurationSec: totalDur, hasAudio: audioOutLabel !== null };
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
  /** Where a video clip's sound is read from: an input, and the trim start within it. */
  clipAudio: (clip: MediaClip) => { idx: number; startSec: number } | undefined;
}

function compileAudio(ctx: AudioCompileCtx): string | null {
  const { tracks, clips, media, parts, mediaSrcInput, audioTrackInput, clipAudio } = ctx;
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
    // Speed: trim the source the clip covers, then retime it to durationSec.
    const span = sourceSpan(mc).toFixed(3);
    const ramped = (mc.speedKeyframes?.length ?? 0) > 0;
    const speedFilter = ramped ? "" : speedFilterFor(mc, mc.speed ?? 1);
    const retime = `asetpts=PTS-STARTPTS` + (speedFilter ? `,${speedFilter}` : "");
    /** The clip's audio from input pad `src`, cut from `start` and retimed; returns its label. */
    const readAudio = (src: string, start: number): string => {
      const out = next("at");
      const cut = `[${src}]atrim=start=${start.toFixed(3)}:duration=${span},${retime}`;
      if (ramped) rampAudio(parts, cut, mc, out, next);
      else parts.push(`${cut}[${out}]`);
      return out;
    };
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
      parts.push(`[${readAudio(`${inputIdx}:a`, mc.sourceInSec)}]${volume},${AUDIO_FORMAT}[${out}]`);
      audioOutLabels.push(`[${placeOnTimeline(parts, out, startSec, next)}]`);
      continue;
    }

    // m.kind === "video"
    if (m.audioTracks && m.audioTracks.length > 0) {
      const clipMuted = mc.mutedTracks ?? [];
      // Every stream plays, whether or not it was extracted to its own file:
      // in a collaboration only the peer who imported the video has those
      // files (paths are local), so requiring them silently dropped the
      // stream's audio from everyone else's exports.
      const live = m.audioTracks.filter((t) => !t.muted && !clipMuted.includes(t.index));
      if (live.length === 0) continue; // all tracks muted on this clip/media

      const perTrack: string[] = [];
      for (const t of live) {
        const fileIdx = audioTrackInput.get(`${m.id}:${t.index}`);
        const src = fileIdx === undefined ? clipAudio(mc) : undefined;
        if (fileIdx !== undefined) perTrack.push(`[${readAudio(`${fileIdx}:a`, mc.sourceInSec)}]`);
        else if (src) perTrack.push(`[${readAudio(`${src.idx}:a:${t.index}`, src.startSec)}]`);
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
      const src = clipAudio(mc);
      if (src === undefined) continue;
      const out = next("ac");
      parts.push(`[${readAudio(`${src.idx}:a`, src.startSec)}]${volume},${AUDIO_FORMAT}[${out}]`);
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
  field: "xPct" | "yPct" | "scale" | "rotation" | "tilt" | "opacity",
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
  if (!kfs || kfs.length === 0) return constantTrack(num((clip as MediaClip)[field]));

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

/**
 * Keyframed opacity (#76): one command per stretch between keyframes, each
 * worked out again on every frame (`TI` runs 0..1 through the stretch).
 */
function animatedOpacityFilter(clip: MediaClip, name: string, fps: number): string {
  const pts = (clip.keyframes ?? [])
    .map((k) => ({ t: k.tSec, v: Math.max(0, Math.min(1, k.opacity ?? clip.opacity)) }))
    .sort((a, b) => a.t - b.t);
  const target = `colorchannelmixer@${name} aa`;
  // Keyframes trimmed off the front sit before 0; start from the value at 0.
  const first = resolveOpacity(clip, clip.startSec);
  const live: typeof pts = [{ t: 0, v: first }, ...pts.filter((p) => p.t > 1e-3)];
  if (pts[0].t > 1e-3) live[0].v = pts[0].v;
  const commands: string[] = [];
  for (let i = 0; i < live.length - 1; i++) {
    const a = live[i];
    const b = live[i + 1];
    if (b.t - a.t < 1e-3) continue;
    commands.push(`${a.t.toFixed(4)}-${b.t.toFixed(4)} [expr] ${target} ${a.v.toFixed(4)}+(${(b.v - a.v).toFixed(4)})*TI`);
  }
  const last = live[live.length - 1];
  commands.push(`${last.t.toFixed(4)} ${target} ${last.v.toFixed(4)}`);
  return `,fps=${fps},sendcmd=c='${commands.join(";")}',colorchannelmixer@${name}=aa=${first.toFixed(4)}`;
}

/**
 * The setpts that moves a clip's frames to where its speed puts them. With
 * speed keyframes the frame time is the inverse of `sourceOffsetAt`: inside a
 * ramp, time = 2s / (v + sqrt(v² + 2as)) for a source offset s into it.
 */
function retimeVideo(clip: MediaClip): string {
  const knots = speedKnots(clip);
  if (knots.length === 1) return `setpts=(PTS-STARTPTS)/${knots[0].v.toFixed(6)}`;
  const s = "(PTS-STARTPTS)*TB";
  const f = (n: number) => n.toFixed(6);
  const last = knots[knots.length - 1];
  let expr = `${f(last.t)}+(${s}-(${f(last.s)}))/${f(last.v)}`;
  for (let i = knots.length - 2; i >= 0; i--) {
    const a = knots[i];
    const b = knots[i + 1];
    const accel = (b.v - a.v) / Math.max(1e-6, b.t - a.t);
    const ds = `(${s}-(${f(a.s)}))`;
    expr = `if(lt(${s},${f(b.s)}),${f(a.t)}+2*${ds}/(${f(a.v)}+sqrt(max(0,${f(a.v * a.v)}+(${f(2 * accel)})*${ds}))),${expr})`;
  }
  expr = `if(lt(${s},${f(knots[0].s)}),${f(knots[0].t)}+(${s}-(${f(knots[0].s)}))/${f(knots[0].v)},${expr})`;
  return `setpts='(${expr})/TB'`;
}

/** Longest stretch of a speed ramp played at one speed, and how many per ramp. */
const RAMP_SLICE_SEC = 0.25;
const RAMP_MAX_SLICES = 40;
/** Overlap that hides the joins between those stretches. */
const RAMP_JOIN_SEC = 0.02;

/**
 * Audio of a clip with speed keyframes (#76). ffmpeg can't glide `atempo`
 * accurately (changing it while it runs drifted over a second in seven), so a
 * ramp is played as short stretches of constant speed, each cut to its exact
 * length and joined with a tiny crossfade.
 */
function rampAudio(parts: string[], cut: string, clip: MediaClip, out: string, next: (p: string) => string): void {
  const D = clip.durationSec;
  const knots = speedKnots(clip);
  const marks = [0, ...knots.map((k) => k.t).filter((t) => t > 0 && t < D), D];
  const cuts = [0];
  for (let i = 0; i < marks.length - 1; i++) {
    const a = marks[i];
    const b = marks[i + 1];
    const steady =
      Math.abs(resolveSpeed(clip, clip.startSec + a) - resolveSpeed(clip, clip.startSec + b)) < 1e-4;
    const n = steady ? 1 : Math.min(RAMP_MAX_SLICES, Math.ceil((b - a) / RAMP_SLICE_SEC));
    for (let j = 1; j <= n; j++) {
      const t = a + ((b - a) * j) / n;
      // Too short to crossfade: let the neighbour cover it.
      if (t - cuts[cuts.length - 1] >= RAMP_JOIN_SEC * 2) cuts.push(t);
    }
  }
  if (cuts.length > 1) cuts[cuts.length - 1] = D;
  else cuts.push(D);

  const count = cuts.length - 1;
  const src = Array.from({ length: count }, () => next("ars"));
  parts.push(
    `${cut},aresample=${AUDIO_RATE}${count > 1 ? `,asplit=${count}` : ""}${src.map((l) => `[${l}]`).join("")}`,
  );
  const played = src.map((label, i) => {
    const from = sourceOffsetAt(clip, cuts[i]);
    const to = sourceOffsetAt(clip, cuts[i + 1]);
    const speed = (to - from) / (cuts[i + 1] - cuts[i]);
    const len = cuts[i + 1] - cuts[i] + (i < count - 1 ? RAMP_JOIN_SEC : 0);
    const filter = speedFilterFor(clip, speed);
    const done = next("arp");
    parts.push(
      `[${label}]atrim=start=${from.toFixed(5)}:end=${(from + len * speed).toFixed(5)},asetpts=PTS-STARTPTS` +
        `${filter ? `,${filter}` : ""},apad=whole_dur=${len.toFixed(5)},atrim=end=${len.toFixed(5)}[${done}]`,
    );
    return done;
  });
  let joined = played[0];
  for (let i = 1; i < count; i++) {
    const label = next("arj");
    parts.push(`[${joined}][${played[i]}]acrossfade=d=${RAMP_JOIN_SEC}:c1=tri:c2=tri[${label}]`);
    joined = label;
  }
  parts.push(`[${joined}]anull[${out}]`);
}

/**
 * Plays audio at `speed`. Pitch kept → atempo (sample-rate agnostic); pitch
 * follows → asetrate (tape effect; assumes 48 kHz, the norm for screen/Twitch
 * captures).
 */
function speedFilterFor(clip: MediaClip, speed: number): string {
  if (Math.abs(speed - 1) < 1e-6) return "";
  return clip.pitchPreserved ?? true
    ? atempoChain(speed)
    : `asetrate=${Math.round(AUDIO_RATE * speed)},aresample=${AUDIO_RATE}`;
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

interface TransformTracks {
  xPct: TransformTrack;
  yPct: TransformTrack;
  scale: TransformTrack;
  rotation: TransformTrack;
  tilt: TransformTrack;
}

function transformTracks(clip: MediaClip | TextClip): TransformTracks {
  return {
    xPct: transformTrack(clip, "xPct", 50),
    yPct: transformTrack(clip, "yPct", 50),
    scale: transformTrack(clip, "scale", 1),
    rotation: transformTrack(clip, "rotation", 0),
    tilt: transformTrack(clip, "tilt", 0),
  };
}

function isTilted(t: TransformTracks): boolean {
  return t.tilt.constant === null || Math.abs(t.tilt.constant) > 1e-3;
}

/**
 * The preview's distance to the screen for `perspective()`, as a share of the
 * stage width (PreviewStage uses `perspective(62.5cqw)`: 1200px on a
 * 1920-wide stage).
 */
const PERSPECTIVE_PER_WIDTH = 0.625;
/** Transparent border around a warped layer, so edge pixels clamp to clear. */
const WARP_BORDER = 2;

/**
 * The preview transform of a layer as one ffmpeg `perspective` warp.
 *
 * Input: a stage-sized (W×H) yuva420p frame with the layer's box (bw×bh: the
 * whole stage for media, the text's size for text) centred in it. Output:
 * that frame warped so that overlaying it at (overlayX, overlayY) on the
 * stage puts every pixel where the preview's CSS draws it:
 *
 *   left/top = (xPct, yPct) of the stage, transform-origin = box centre,
 *   transform = perspective(d) translate(-50%,-50%) rotateX(tilt) rotateZ(rot) scale(s)
 *
 * A point q of the box (relative to its centre) is scaled, rotated, tilted,
 * shifted by (-bw/2, -bh/2) and projected toward the transform origin, which
 * sits at (anchor + box/2) on the stage. The warp maps the frame's corners
 * through that; it is a plane-to-plane homography, so mapping the corners
 * maps every pixel in between. Expressions read clip time as frame count /
 * fps, so a keyframed transform animates (`eval=frame`).
 */
function perspectivePlacement(
  t: TransformTracks,
  W: number,
  H: number,
  bw: number,
  bh: number,
  fps: number,
): { filter: string; overlayX: string; overlayY: string } {
  const b = WARP_BORDER;
  const d = (PERSPECTIVE_PER_WIDTH * W).toFixed(3);
  const animated = [t.xPct, t.yPct, t.scale, t.rotation, t.tilt].some((k) => k.constant === null);
  const T = `(in/${fps})`;
  const S = `(${t.scale.expr(T)})`;
  const R = `((${t.rotation.expr(T)})*PI/180)`;
  const TL = `((${t.tilt.expr(T)})*PI/180)`;
  const AX = `((${t.xPct.expr(T)})*${(W / 100).toFixed(6)})`;
  const AY = `((${t.yPct.expr(T)})*${(H / 100).toFixed(6)})`;
  const corner = (qx: number, qy: number) => {
    const rx = `(${qx}*${S}*cos(${R})-(${qy})*${S}*sin(${R}))`;
    const ry = `(${qx}*${S}*sin(${R})+(${qy})*${S}*cos(${R}))`;
    const den = `(${d}-${ry}*sin(${TL}))`;
    // Never divide by ~0: a corner level with the eye would go to infinity.
    const f = `(${d}/if(lt(abs(${den}),1),1,${den}))`;
    return {
      x: `${AX}+${(bw / 2 + b).toFixed(3)}+(${rx}-${(bw / 2).toFixed(3)})*${f}`,
      y: `${AY}+${(bh / 2 + b).toFixed(3)}+(${ry}*cos(${TL})-${(bh / 2).toFixed(3)})*${f}`,
    };
  };
  const hx = W / 2 + b;
  const hy = H / 2 + b;
  const c = [corner(-hx, -hy), corner(hx, -hy), corner(-hx, hy), corner(hx, hy)];
  const coords = c.map((p, i) => `x${i}='${p.x}':y${i}='${p.y}'`).join(":");
  return {
    filter:
      `,pad=${W + 2 * b}:${H + 2 * b}:${b}:${b}:color=black@0` +
      `,perspective=${coords}:sense=destination${animated ? ":eval=frame" : ""}`,
    overlayX: `-${b}`,
    overlayY: `-${b}`,
  };
}

/**
 * drawtext's `y` for text whose line box is centred on y = 0, the way the
 * preview's CSS centres it (translate -50% of a line-height: normal box).
 *
 * drawtext's own box (`text_h`) is the ink of the glyphs actually drawn, so
 * centring that moved text by how its ink sits in the line: a "-" (ink only
 * mid-line) rendered ~60 px higher than the preview at large sizes (#65
 * follow-up: the red strike-through line landed above the word). CSS puts the
 * first baseline at centre + (ascent - descent)/2 for one line, minus half a
 * line per extra line; drawtext places the ink top, and the baseline sits
 * `max_glyph_a` below it.
 */
function textBaselineShift(text: string): string {
  const extra = Math.max(0, (text || " ").split("\n").length - 1);
  const lines = extra > 0 ? `-${extra}*(font_a+font_d)/2` : "";
  return `+(font_a-font_d)/2-max_glyph_a${lines}`;
}

/** Size of the preview's text box (white-space: pre, line-height normal). */
function measureText(text: string, fontFamily: string, sizePx: number): { width: number; height: number } {
  const lines = text.split("\n");
  let width = 0;
  try {
    const canvas =
      typeof OffscreenCanvas !== "undefined"
        ? new OffscreenCanvas(1, 1)
        : typeof document !== "undefined"
        ? document.createElement("canvas")
        : null;
    const ctx = canvas?.getContext("2d") as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (ctx) {
      ctx.font = `${sizePx}px ${fontFamily}`;
      for (const l of lines) width = Math.max(width, ctx.measureText(l).width);
    }
  } catch {
    /* no canvas: estimate below */
  }
  if (!width) width = Math.max(...lines.map((l) => l.length)) * sizePx * 0.55;
  return { width, height: lines.length * sizePx * 1.2 };
}

/**
 * Hide the cropped edges of the stage-sized box (the preview's
 * `clip-path: inset(...)` on the media element), keeping the frame's size.
 */
function cropBoxFilterFor(crop: MediaClip["crop"] | undefined, W: number, H: number): string {
  const f = cropFilterFor(crop);
  if (!f) return "";
  const m = /crop=iw\*([\d.]+):ih\*([\d.]+):iw\*([\d.]+):ih\*([\d.]+)/.exec(f)!;
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  const cw = even(W * Number(m[1]));
  const ch = even(H * Number(m[2]));
  const cx = Math.min(W - cw, even(W * Number(m[3])));
  const cy = Math.min(H - ch, even(H * Number(m[4])));
  return `,crop=${cw}:${ch}:${cx}:${cy},pad=${W}:${H}:${cx}:${cy}:color=black@0`;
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

/** Whether a clip of a video plays any of that video's sound (mirrors compileAudio's skips). */
function readsVideoAudio(mc: MediaClip, m: MediaItem, tracks: Track[]): boolean {
  if (m.kind !== "video") return false;
  const track = tracks.find((t) => t.id === mc.trackId);
  if (track?.muted) return false;
  if ((mc.volumeKeyframes?.length ?? 0) === 0 && mc.volume * (track?.volume ?? 1) <= 0) return false;
  if (m.audioTracks && m.audioTracks.length > 0) {
    const muted = mc.mutedTracks ?? [];
    return m.audioTracks.some((t) => !t.muted && !muted.includes(t.index));
  }
  return true;
}

/** `w:h` of a `src` frame fitted inside `dst` (aspect kept, even sizes). */
function fitDims(srcW: number, srcH: number, dstW: number, dstH: number): string {
  const k = Math.min(dstW / srcW, dstH / srcH);
  const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
  return `${even(Math.min(dstW, srcW * k + 0.5))}:${even(Math.min(dstH, srcH * k + 0.5))}`;
}

/**
 * Everything drawn on the stage, bottom layer first; within a track, earlier
 * clips first. Matches the preview's order (`layerOrder`).
 */
function collectLayers(
  tracks: Track[],
  clips: Record<string, Clip>,
  media: MediaItem[],
): (OrderedVideoClip | { text: TextClip })[] {
  const out: (OrderedVideoClip | { text: TextClip })[] = [];
  for (const tr of layerOrder(tracks)) {
    const ordered = tr.clipIds
      .map((id) => clips[id])
      .filter((c): c is Clip => Boolean(c))
      .sort((a, b) => a.startSec - b.startSec);
    for (const c of ordered) {
      if (c.kind === "text") {
        out.push({ text: c });
        continue;
      }
      if (c.kind === "audio") continue;
      const m = media.find((mm) => mm.id === c.mediaId);
      if (m) out.push({ clip: c, media: m });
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
