import { toPlayableUrl } from "@/lib/media";
import { previewPath } from "@/lib/proxy";
import { MAX_VOLUME, applyLoudness } from "@/lib/audioGain";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MAX_SCALE, MIN_SCALE, cropClipPath, layerOrder, previousClipOnTrack, resolveOpacity, resolveSpeed, resolveTransform, resolveVolume, sourceOffsetAt, type ResolvedTransform } from "@/lib/clips";
import { useEditor } from "@/state/editor";
import type { AspectRatio, Clip, MediaClip, MediaItem, TextClip } from "@/types";

// Stage that renders whatever clip is active at the playhead. Phase-2-MVP version:
// - Topmost video clip drives a single <video> element.
// - Audio tracks each get a hidden <audio> element synced to the playhead.
// - Text clips render as absolutely-positioned divs over the video.
//
// Phase 3 will replace this with a WebGPU compositor so multiple video tracks
// can layer with proper opacity / blend / filters, all on the GPU.

interface Props {
  aspect: AspectRatio;
}

// Prefetch every image media item's decoded bitmap once so switching between
// adjacent image clips (common when they're placed edge-to-edge with no gap)
// doesn't show a blank frame while the new <img> loads/decodes for the first
// time. <video> elements avoid this because `preload="auto"` warms them ahead
// of time; <img> has no equivalent, so without this the timeline can flash
// "no image" for a frame or two right at the clip boundary, even though the
// clips themselves are perfectly adjacent.
const imagePrefetchCache = new Set<string>();
function usePrefetchImages(media: MediaItem[]) {
  useEffect(() => {
    for (const m of media) {
      if (m.kind !== "image") continue;
      const url = toPlayableUrl(m.src);
      if (imagePrefetchCache.has(url)) continue;
      imagePrefetchCache.add(url);
      const img = new Image();
      img.decoding = "async";
      img.src = url;
    }
  }, [media]);
}

export function PreviewStage({ aspect }: Props) {
  const playheadSec = useEditor((s) => s.playheadSec);
  const isPlaying = useEditor((s) => s.isPlaying);
  const tracks = useEditor((s) => s.tracks);
  const clips = useEditor((s) => s.clips);
  const media = useEditor((s) => s.media);
  usePrefetchImages(media);

  // All visible (video/image/text) layers to draw at the playhead, back to
  // front in track order. One active clip per track — plus, during a transition, the
  // previous clip on that track as an "outgoing" layer blended underneath the
  // incoming one. Rendering every layer (not just the topmost) also lets a
  // clip's opacity reveal the layers beneath it instead of black.
  const layers = useMemo(
    () => collectActiveLayers(tracks, clips, media, playheadSec),
    [tracks, clips, media, playheadSec],
  );

  const activeAudios = useMemo(
    () => collectActiveAudios(tracks, clips, media, playheadSec),
    [tracks, clips, media, playheadSec],
  );

  const isEmpty = layers.length === 0;

  return (
    <StageFrame aspect={aspect}>
      {isEmpty && <EmptyStage />}

      {layers.map((layer) => {
        if ("text" in layer) return <TextLayer key={layer.key} clip={layer.text} playheadSec={playheadSec} />;
        const { key, clip, media: m, volume, extraOpacity, clipStyle } = layer;
        return m.kind === "video" ? (
          <VideoLayer
            key={key}
            media={m}
            clip={clip}
            playheadSec={playheadSec}
            isPlaying={isPlaying}
            volume={volume}
            extraOpacity={extraOpacity}
            clipStyle={clipStyle}
          />
        ) : (
          <ImageLayer
            key={key}
            media={m}
            clip={clip}
            playheadSec={playheadSec}
            extraOpacity={extraOpacity}
            clipStyle={clipStyle}
          />
        );
      })}

      {activeAudios.map((a) => (
        <AudioLayer key={`${a.trackId}:${a.clip.id}`} {...a} isPlaying={isPlaying} playheadSec={playheadSec} />
      ))}
    </StageFrame>
  );
}

// ── Layers ─────────────────────────────────────────────────────────────────

function VideoLayer({
  media,
  clip,
  playheadSec,
  isPlaying,
  volume,
  extraOpacity = 1,
  clipStyle,
}: {
  media: MediaItem;
  clip: MediaClip;
  playheadSec: number;
  isPlaying: boolean;
  volume: number;
  extraOpacity?: number;
  clipStyle?: React.CSSProperties;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  // Only streams we actually have a local file for (a collaborator may know
  // the track list before its extraction has run here).
  const audioTracks = (media.audioTracks ?? []).filter((t) => t.filepath);
  const mutedTracks = clip.mutedTracks ?? [];
  // Per-stream audio takeover: only mute the muxed <video> audio and route sound
  // through individual extracted <audio> siblings when the user has actually
  // muted at least one track. In the default case (nothing muted) the <video>
  // plays its own muxed audio — all streams already mixed — so sound never
  // depends on the extracted tracks loading/playing successfully.
  const useExtractedAudio = audioTracks.length > 0 && mutedTracks.length > 0;
  const speed = resolveSpeed(clip, playheadSec);
  const pitchPreserved = clip.pitchPreserved ?? true;
  // Preview-only skim rate from the transport slider (never affects export).
  const previewRate = useEditor((s) => s.previewRate);

  // Playback speed + whether pitch follows it.
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    v.playbackRate = mediaRate(speed, previewRate);
    (v as HTMLMediaElement & { preservesPitch?: boolean }).preservesPitch = pitchPreserved;
  }, [speed, pitchPreserved, previewRate]);

  // Sync currentTime to the source position for this playhead (speed-scaled).
  // While playing, let the element run on its own clock and only correct a LARGE
  // gap (a real seek). Constantly re-seeking to the rAF playhead is what caused
  // the clip-boundary stutter, the seek-while-playing breakage, and the brief
  // "double audio" overlap. When paused (scrubbing) keep a tight sync.
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    const target = clip.sourceInSec + sourceOffsetAt(clip, playheadSec - clip.startSec);
    if (!Number.isFinite(target)) return;
    if (Math.abs(v.currentTime - target) > (isPlaying ? 0.5 * Math.max(1, previewRate) : 0.08)) {
      try {
        v.currentTime = target;
      } catch {
        /* seek failed mid-load */
      }
      if (isPlaying) v.play().catch(() => {});
    }
  }, [playheadSec, clip.startSec, clip.sourceInSec, clip.speedKeyframes, speed, isPlaying]);

  // Drive play/pause off isPlaying.
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    if (isPlaying) {
      v.play().catch(() => {});
    } else {
      v.pause();
    }
  }, [isPlaying]);

  // Force-stop playback when this layer is torn down (clip cut to a different
  // media item, or scrubbing jumped past it). Some WebViews keep an in-flight
  // play() running for a moment after the <video> is removed from the DOM, so
  // its audio briefly overlaps the next clip's — heard as doubled audio. An
  // explicit pause on unmount silences it immediately.
  useEffect(() => {
    const v = ref.current;
    return () => {
      v?.pause();
    };
  }, []);

  // Volume + opacity. When the user has muted a specific stream we hand audio
  // off to the extracted <audio> siblings and silence the muxed track; otherwise
  // the <video> carries the sound itself (boost-aware via applyLoudness).
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    applyLoudness(v, useExtractedAudio ? 0 : volume);
  }, [volume, useExtractedAudio]);

  return (
    <>
      <div
        data-cliplayer={clip.id}
        style={{ ...transformStyle(resolveTransform(clip, playheadSec)), ...clipStyle }}
      >
        <video
          ref={ref}
          src={toPlayableUrl(previewPath(media))}
          playsInline
          preload="auto"
          crossOrigin="anonymous"
          className="w-full h-full object-contain"
          style={{ opacity: resolveOpacity(clip, playheadSec) * extraOpacity, clipPath: cropClipPath(clip.crop) }}
        />
      </div>
      {useExtractedAudio &&
        audioTracks.map((t) => (
          <ExtractedAudioTrack
            key={t.index}
            track={t}
            clip={clip}
            muted={mutedTracks.includes(t.index)}
            isPlaying={isPlaying}
            playheadSec={playheadSec}
            trackVolume={volume}
          />
        ))}
    </>
  );
}

function ExtractedAudioTrack({
  track,
  clip,
  muted,
  isPlaying,
  playheadSec,
  trackVolume,
}: {
  track: import("@/types").AudioTrackInfo;
  clip: MediaClip;
  muted: boolean;
  isPlaying: boolean;
  playheadSec: number;
  trackVolume: number;
}) {
  const ref = useRef<HTMLAudioElement>(null);
  const effectiveVolume = muted ? 0 : trackVolume;
  const speed = resolveSpeed(clip, playheadSec);
  const pitchPreserved = clip.pitchPreserved ?? true;
  // Preview-only skim rate from the transport slider (never affects export).
  const previewRate = useEditor((s) => s.previewRate);

  useEffect(() => {
    const a = ref.current;
    if (!a) return;
    a.playbackRate = mediaRate(speed, previewRate);
    (a as HTMLMediaElement & { preservesPitch?: boolean }).preservesPitch = pitchPreserved;
  }, [speed, pitchPreserved, previewRate]);

  useEffect(() => {
    const a = ref.current;
    if (!a) return;
    const target = clip.sourceInSec + sourceOffsetAt(clip, playheadSec - clip.startSec);
    if (!Number.isFinite(target)) return;
    if (Math.abs(a.currentTime - target) > (isPlaying ? 0.5 * Math.max(1, previewRate) : 0.08)) {
      try {
        a.currentTime = target;
      } catch {
        /* seek failed mid-load */
      }
      if (isPlaying) a.play().catch(() => {});
    }
  }, [playheadSec, clip.startSec, clip.sourceInSec, clip.speedKeyframes, speed, isPlaying]);

  useEffect(() => {
    const a = ref.current;
    if (!a) return;
    if (isPlaying) {
      a.play().catch(() => {});
    } else {
      a.pause();
    }
  }, [isPlaying]);

  // See VideoLayer's matching cleanup: force-stop on unmount so a torn-down
  // track can't keep sounding alongside whatever replaces it.
  useEffect(() => {
    const a = ref.current;
    return () => {
      a?.pause();
    };
  }, []);

  useEffect(() => {
    const a = ref.current;
    if (!a) return;
    applyLoudness(a, effectiveVolume);
  }, [effectiveVolume]);

  if (!track.filepath) return null;
  return (
    <audio
      ref={ref}
      src={toPlayableUrl(track.filepath)}
      preload="auto"
      crossOrigin="anonymous"
    />
  );
}

function ImageLayer({
  media,
  clip,
  playheadSec,
  extraOpacity = 1,
  clipStyle,
}: {
  media: MediaItem;
  clip: MediaClip;
  playheadSec: number;
  extraOpacity?: number;
  clipStyle?: React.CSSProperties;
}) {
  return (
    <div
      data-cliplayer={clip.id}
      style={{ ...transformStyle(resolveTransform(clip, playheadSec)), ...clipStyle }}
    >
      <img
        src={toPlayableUrl(media.src)}
        alt=""
        className="w-full h-full object-contain"
        style={{ opacity: resolveOpacity(clip, playheadSec) * extraOpacity, clipPath: cropClipPath(clip.crop) }}
      />
    </div>
  );
}

function TextLayer({ clip, playheadSec }: { clip: TextClip; playheadSec: number }) {
  const tf = resolveTransform(clip, playheadSec);
  // fontSizePx is authored against the project frame height (export scales it by
  // outputHeight / project.height), so size it in stage-relative cqh units —
  // otherwise the text stays a fixed pixel size while the preview resizes.
  const projectHeight = useEditor((s) => s.project.height);
  return (
    <div
      data-cliplayer={clip.id}
      className="absolute text-center"
      style={{
        left: `${tf.xPct}%`,
        top: `${tf.yPct}%`,
        transform: `perspective(62.5cqw) translate(-50%, -50%) rotateX(${tf.tilt}deg) rotateZ(${tf.rotation}deg) scale(${tf.scale})`,
        transformOrigin: "center",
        fontFamily: clip.fontFamily,
        fontSize: `${(clip.fontSizePx / Math.max(1, projectHeight)) * 100}cqh`,
        color: clip.color,
        textShadow: "0 2px 12px rgba(0,0,0,0.55)",
        pointerEvents: "none",
        // Size to content (honoring explicit newlines) so positioning the text
        // near a stage edge doesn't squeeze its width and force it to re-wrap.
        whiteSpace: "pre",
        width: "max-content",
        maxWidth: "none",
      }}
    >
      {clip.text}
    </div>
  );
}

// Absolute, stage-sized box centered on (xPct,yPct), scaled, rotated and tilted.
// Media fills it with object-contain, so the default 50/50/scale-1/0°/0° overlays
// the whole stage exactly as before; changing the transform moves/zooms/rotates.
function transformStyle(t: ResolvedTransform): React.CSSProperties {
  return {
    position: "absolute",
    left: `${t.xPct}%`,
    top: `${t.yPct}%`,
    width: "100%",
    height: "100%",
    transform: `perspective(62.5cqw) translate(-50%, -50%) rotateX(${t.tilt}deg) rotateZ(${t.rotation}deg) scale(${t.scale})`,
    transformOrigin: "center",
  };
}

interface ActiveAudio {
  trackId: string;
  clip: MediaClip;
  media: MediaItem;
  volume: number;
}

function AudioLayer(props: ActiveAudio & { isPlaying: boolean; playheadSec: number }) {
  const { clip, media, volume, isPlaying, playheadSec } = props;
  // Detached audio from a multi-stream video: an <audio> element on the muxed
  // file only plays its default stream, so the other streams went silent and
  // couldn't be muted individually. Play every extracted stream instead, each
  // honoring this clip's per-track mute.
  const tracks = (media.audioTracks ?? []).filter((t) => t.filepath);
  if (tracks.length > 0) {
    const mutedTracks = clip.mutedTracks ?? [];
    return (
      <>
        {tracks.map((t) => (
          <ExtractedAudioTrack
            key={t.index}
            track={t}
            clip={clip}
            muted={mutedTracks.includes(t.index)}
            isPlaying={isPlaying}
            playheadSec={playheadSec}
            trackVolume={volume}
          />
        ))}
      </>
    );
  }
  return <MuxedAudioLayer {...props} />;
}

function MuxedAudioLayer({
  clip,
  media,
  volume,
  isPlaying,
  playheadSec,
}: ActiveAudio & { isPlaying: boolean; playheadSec: number }) {
  const ref = useRef<HTMLAudioElement>(null);
  const speed = resolveSpeed(clip, playheadSec);
  const pitchPreserved = clip.pitchPreserved ?? true;
  // Preview-only skim rate from the transport slider (never affects export).
  const previewRate = useEditor((s) => s.previewRate);

  useEffect(() => {
    const a = ref.current;
    if (!a) return;
    a.playbackRate = mediaRate(speed, previewRate);
    (a as HTMLMediaElement & { preservesPitch?: boolean }).preservesPitch = pitchPreserved;
  }, [speed, pitchPreserved, previewRate]);

  useEffect(() => {
    const a = ref.current;
    if (!a) return;
    const target = clip.sourceInSec + sourceOffsetAt(clip, playheadSec - clip.startSec);
    if (!Number.isFinite(target)) return;
    if (Math.abs(a.currentTime - target) > (isPlaying ? 0.5 * Math.max(1, previewRate) : 0.08)) {
      try {
        a.currentTime = target;
      } catch {
        /* seek failed mid-load */
      }
      if (isPlaying) a.play().catch(() => {});
    }
  }, [playheadSec, clip.startSec, clip.sourceInSec, clip.speedKeyframes, speed, isPlaying]);

  useEffect(() => {
    const a = ref.current;
    if (!a) return;
    if (isPlaying) {
      a.play().catch(() => {});
    } else {
      a.pause();
    }
  }, [isPlaying]);

  // See VideoLayer's matching cleanup: force-stop on unmount so a torn-down
  // audio clip can't keep sounding alongside whatever replaces it.
  useEffect(() => {
    const a = ref.current;
    return () => {
      a?.pause();
    };
  }, []);

  useEffect(() => {
    const a = ref.current;
    if (!a) return;
    applyLoudness(a, volume);
  }, [volume]);

  return (
    <audio
      ref={ref}
      src={toPlayableUrl(media.src)}
      preload="auto"
      crossOrigin="anonymous"
    />
  );
}

// ── On-stage move / resize ───────────────────────────────────────────────────
//
// Overlay that lets the user drag the selected clip around the stage and resize
// it with corner handles, as an alternative to the Inspector sliders (both write
// the same xPct/yPct/scale). We measure the live layer element via its
// `data-cliplayer` attribute so the selection box hugs the real rendered bounds
// (works for both media boxes and content-sized text).

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

function StageInteraction({ stageRef }: { stageRef: React.RefObject<HTMLDivElement | null> }) {
  const clip = useEditor((s): Clip | null => {
    if (s.selectedClipIds.length !== 1) return null;
    return s.clips[s.selectedClipIds[0]] ?? null;
  });
  const playheadSec = useEditor((s) => s.playheadSec);
  const setTransformAtPlayhead = useEditor((s) => s.setTransformAtPlayhead);
  const pushHistory = useEditor((s) => s.pushHistory);

  const [box, setBox] = useState<Box | null>(null);

  // Re-measure whenever the clip (transform/text) changes, the playhead moves
  // (keyframed clips shift over time), or the stage resizes.
  const editable = clip != null && clip.kind !== "audio";
  const transformKey = clip
    ? `${clip.id}:${clip.xPct}:${clip.yPct}:${clip.scale}:${clip.keyframes?.length ?? 0}:${playheadSec.toFixed(3)}:${"fontSizePx" in clip ? clip.fontSizePx : ""}:${"text" in clip ? clip.text : ""}`
    : null;

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage || !clip || !editable) {
      setBox(null);
      return;
    }
    const measure = () => {
      const el = stage.querySelector<HTMLElement>(`[data-cliplayer="${clip.id}"]`);
      if (!el) {
        setBox(null);
        return;
      }
      const s = stage.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      setBox({ left: r.left - s.left, top: r.top - s.top, width: r.width, height: r.height });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [clip, editable, transformKey, stageRef]);

  if (!clip || !editable || !box) return null;

  const stageRect = () => stageRef.current?.getBoundingClientRect() ?? null;

  // Drag the whole layer → update xPct/yPct.
  const onMoveDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = stageRect();
    if (!rect) return;
    pushHistory();
    const startX = e.clientX;
    const startY = e.clientY;
    const base = resolveTransform(clip, playheadSec);
    const baseX = base.xPct;
    const baseY = base.yPct;
    const onMove = (ev: PointerEvent) => {
      const dxPct = ((ev.clientX - startX) / rect.width) * 100;
      const dyPct = ((ev.clientY - startY) / rect.height) * 100;
      setTransformAtPlayhead(clip.id, {
        xPct: clamp(baseX + dxPct, -50, 150),
        yPct: clamp(baseY + dyPct, -50, 150),
      });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  // Drag a corner → scale about the layer center.
  const onResizeDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = stageRect();
    if (!rect) return;
    pushHistory();
    const cx = rect.left + box.left + box.width / 2;
    const cy = rect.top + box.top + box.height / 2;
    const startDist = Math.hypot(e.clientX - cx, e.clientY - cy) || 1;
    const baseScale = resolveTransform(clip, playheadSec).scale;
    const onMove = (ev: PointerEvent) => {
      const dist = Math.hypot(ev.clientX - cx, ev.clientY - cy);
      const next = clamp((baseScale * dist) / startDist, MIN_SCALE, MAX_SCALE);
      setTransformAtPlayhead(clip.id, { scale: next });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const handle = "absolute w-3 h-3 rounded-sm bg-we-teal border border-white shadow pointer-events-auto";
  return (
    <div
      className="absolute border-2 border-we-teal/90 cursor-move pointer-events-auto"
      style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
      onPointerDown={onMoveDown}
    >
      <span className={`${handle} -left-1.5 -top-1.5 cursor-nwse-resize`} onPointerDown={onResizeDown} />
      <span className={`${handle} -right-1.5 -top-1.5 cursor-nesw-resize`} onPointerDown={onResizeDown} />
      <span className={`${handle} -left-1.5 -bottom-1.5 cursor-nesw-resize`} onPointerDown={onResizeDown} />
      <span className={`${handle} -right-1.5 -bottom-1.5 cursor-nwse-resize`} onPointerDown={onResizeDown} />
    </div>
  );
}

function clamp(v: number, min: number, max: number) {
  return Math.max(min, Math.min(max, v));
}

// ── Helpers ────────────────────────────────────────────────────────────────

function StageFrame({
  aspect,
  children,
}: {
  aspect: AspectRatio;
  children: React.ReactNode;
}) {
  const [w, h] = aspect.split(":").map((n) => parseInt(n, 10));
  const stageRef = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={stageRef}
      className="relative bg-black grid place-items-center overflow-hidden"
      // Fit-to-area: take the largest w×h that fits the size-container parent
      // while preserving aspect. One axis maxes out, the other is derived — so
      // tall (9:16) or wide (21:9) frames always scale fully inside the preview.
      style={{
        aspectRatio: `${w} / ${h}`,
        width: `min(100cqw, calc(100cqh * ${w} / ${h}))`,
        height: `min(100cqh, calc(100cqw * ${h} / ${w}))`,
        // Make the stage itself a size container so layers can size in cqw/cqh
        // relative to the rendered frame (text scales with the preview).
        containerType: "size",
      }}
    >
      {children}
      <StageInteraction stageRef={stageRef} />
    </div>
  );
}

function EmptyStage() {
  return (
    <div className="flex flex-col items-center gap-3 text-we-muted">
      <div className="w-14 h-14 rounded-full bg-we-panel/10 grid place-items-center">
        <span className="text-white/80 font-semibold text-lg tracking-tight">we</span>
      </div>
      <p className="text-sm">Nothing to preview</p>
    </div>
  );
}

// Volume clamp allows boost above unity (up to MAX_VOLUME); the gain node in
// applyLoudness carries anything over 1.0 since element.volume can't exceed it.
function clampVol(v: number) {
  return Math.max(0, Math.min(MAX_VOLUME, v));
}

interface VisualEntry {
  key: string;
  clip: MediaClip;
  media: MediaItem;
  volume: number;
  /** Multiplies clip.opacity (crossfade ramp). */
  extraOpacity: number;
  /** Extra style on the layer box (e.g. wipe clip-path). */
  clipStyle?: React.CSSProperties;
}

interface TextEntry {
  key: string;
  text: TextClip;
}

// One active layer per video, image or text track, bottom first, plus the
// previous clip as an "outgoing" layer during a transition (blended under the
// incoming one).
function collectActiveLayers(
  tracks: ReturnType<typeof useEditor.getState>["tracks"],
  clips: ReturnType<typeof useEditor.getState>["clips"],
  media: ReturnType<typeof useEditor.getState>["media"],
  playheadSec: number,
): (VisualEntry | TextEntry)[] {
  const out: (VisualEntry | TextEntry)[] = [];

  for (const track of layerOrder(tracks)) {
    if (track.kind === "text") {
      for (const cid of track.clipIds) {
        const c = clips[cid];
        if (c?.kind !== "text") continue;
        if (c.startSec <= playheadSec && playheadSec < c.startSec + c.durationSec) out.push({ key: c.id, text: c });
      }
      continue;
    }
    let active: MediaClip | null = null;
    for (const cid of track.clipIds) {
      const c = clips[cid];
      if (!c || c.kind === "text") continue;
      if (c.startSec <= playheadSec && playheadSec < c.startSec + c.durationSec) {
        active = c as MediaClip;
        break;
      }
    }
    if (!active) continue;
    const mActive = media.find((m) => m.id === active!.mediaId);
    if (!mActive) continue;
    const vol = (c: MediaClip) =>
      track.muted ? 0 : clampVol(resolveVolume(c, playheadSec) * track.volume);

    const tr = active.transition;
    const local = playheadSec - active.startSec;
    if (tr && tr.durationSec > 0 && local >= 0 && local < tr.durationSec) {
      const prev = previousClipOnTrack(clips, active);
      const mPrev = prev && prev.kind !== "text" ? media.find((m) => m.id === (prev as MediaClip).mediaId) : null;
      if (prev && mPrev) {
        const p = local / tr.durationSec; // incoming progress 0..1
        // Outgoing (behind): the previous clip's source keeps playing past its
        // cut into the lead-in window, fading out *visually*. Its audio is
        // silenced — playing both clips' audio at once during the transition
        // read as a doubled/echoing track, so only the incoming clip is heard.
        out.push({
          key: `${track.id}-out`,
          clip: prev as MediaClip,
          media: mPrev,
          volume: 0,
          extraOpacity: 1 - p,
        });
        // Incoming (front): crossfade ramps opacity; wipe reveals left→right.
        // Audio plays at its normal level (no fade-in) so there's exactly one
        // audible source through the transition.
        out.push({
          key: `${track.id}:${active.mediaId}`,
          clip: active,
          media: mActive,
          volume: vol(active),
          extraOpacity: tr.type === "crossfade" ? p : 1,
          clipStyle: tr.type === "wipe" ? { clipPath: `inset(0 ${(1 - p) * 100}% 0 0)` } : undefined,
        });
        continue;
      }
    }

    out.push({
      key: `${track.id}:${active.mediaId}`,
      clip: active,
      media: mActive,
      volume: vol(active),
      extraOpacity: 1,
    });
  }
  return out;
}

function collectActiveAudios(
  tracks: ReturnType<typeof useEditor.getState>["tracks"],
  clips: ReturnType<typeof useEditor.getState>["clips"],
  media: ReturnType<typeof useEditor.getState>["media"],
  playheadSec: number,
): ActiveAudio[] {
  const out: ActiveAudio[] = [];
  // Per-stream clips of one multi-track source (e.g. Mic / Game / Discord each
  // detached onto its own track) can only be told apart once the streams are
  // extracted to their own files. Until then each would play the full muxed
  // mix, so the same audio is heard several times over (#58). Play that mix
  // once per source + sync offset instead.
  const muxedSeen = new Set<string>();
  for (const track of tracks) {
    // Collect audio from dedicated audio tracks AND from video tracks that have
    // had their audio detached (kind === "audio" clips sitting on a video track).
    // Previously this skipped all non-"audio" tracks, silencing detached audio.
    if (track.kind !== "audio" && track.kind !== "video") continue;
    if (track.muted) continue;
    for (const cid of track.clipIds) {
      const c = clips[cid];
      // Only process audio-kind clips here; video clips handle their own audio
      // via the <video> element (or ExtractedAudioTrack for multi-stream).
      if (!c || c.kind !== "audio") continue;
      if (c.startSec <= playheadSec && playheadSec < c.startSec + c.durationSec) {
        const m = media.find((mm) => mm.id === (c as MediaClip).mediaId);
        if (!m) continue;
        const mc = c as MediaClip;
        const hasStreamFiles = (m.audioTracks ?? []).some((t) => t.filepath);
        if (!hasStreamFiles && (m.audioTracks?.length ?? 0) > 1) {
          // What's heard right now: the same moment of the file at the same speed.
          const at = mc.sourceInSec + sourceOffsetAt(mc, playheadSec - mc.startSec);
          const key = `${m.id}:${at.toFixed(2)}:${resolveSpeed(mc, playheadSec).toFixed(3)}`;
          if (muxedSeen.has(key)) continue;
          muxedSeen.add(key);
        }
        out.push({
          trackId: track.id,
          clip: c as MediaClip,
          media: m,
          volume: clampVol(resolveVolume(c as MediaClip, playheadSec) * track.volume),
        });
      }
    }
  }
  return out;
}

// Element playbackRate = clip speed x preview skim rate, clamped to the range
// Chromium/WebView2 accepts (0.0625-16) so extreme combos don't throw.
function mediaRate(clipSpeed: number, previewRate: number): number {
  return Math.min(16, Math.max(0.0625, clipSpeed * previewRate));
}
