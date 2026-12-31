// Domain types for the editor. Phase 0 stubs the shape so components can be
// typed end-to-end; Phase 1 fills in real behavior (clip splitting, ranges, etc.).

export type MediaKind = "video" | "image" | "audio";

/** A marker saved inside a media file, e.g. one set in OBS while recording (#69). */
export interface MediaChapter {
  /** Position in the source file, in seconds. */
  sec: number;
  label: string;
}

export interface AudioTrackInfo {
  /** Index among audio streams (0, 1, 2…) — matches ffmpeg `-map 0:a:N`. */
  index: number;
  /** Codec name from ffprobe (e.g. "aac", "opus"). */
  codec?: string;
  /** Channel count from ffprobe. */
  channels?: number;
  /** ISO language tag (e.g. "eng", "jpn"). */
  language?: string;
  /** Stream-level title from ffprobe tags. */
  title?: string;
  /** MP4/MOV handler name — where OBS stores per-track names ("Mic", "Game"). */
  handlerName?: string;
  /** Name the user gave this stream in WeEdit. Wins over anything in the file. */
  name?: string;
  /** Absolute path to the extracted single-stream audio file. */
  filepath: string;
  /** True if the user has muted this track for playback. */
  muted: boolean;
}

export interface MediaItem {
  id: string;
  name: string;
  kind: MediaKind;
  /** Absolute path on disk (or NAS URL once Phase 5 lands). */
  src: string;
  /** Source duration in seconds (videos / audio). */
  durationSec?: number;
  /** Source resolution (videos / images). */
  width?: number;
  height?: number;
  /** Thumbnail data URL or local path. Generated on import. */
  thumbnail?: string;
  /**
   * For videos with multiple audio streams, the per-stream extracted files
   * + mute state. When this is present, PreviewStage mutes the muxed video
   * audio and plays these tracks instead so the user can toggle each
   * independently. Undefined for single-audio videos and other media.
   */
  audioTracks?: AudioTrackInfo[];
  /** Markers found in the file; they join the timeline's when it's placed there. */
  chapters?: MediaChapter[];
  importedAt: number;
  /**
   * Content hash (streamed sha256) of the source file. The cross-peer identity
   * for collaboration: a collaborator matches this against files it already has
   * and fetches the bytes peer-to-peer when it doesn't. Computed lazily once a
   * session starts. Undefined for media that hasn't been hashed yet.
   */
  contentHash?: string;
  /** Source file size in bytes (transfer manifest / progress). */
  size?: number;
  /** Source file extension without the dot (e.g. "mp4") — names the cache file. */
  ext?: string;
  /**
   * Local-only: a small editing copy of a big video, used by the preview for
   * smooth playback/scrubbing (export always reads `src`). Never synced.
   */
  previewSrc?: string;
  /**
   * Collaboration only, per-peer local: `src` currently points at a small
   * editing copy (proxy) while the original is still downloading. Never synced.
   * Export refuses to run while any clip uses a proxy.
   */
  srcIsProxy?: boolean;
}

export type TrackKind = "video" | "image" | "audio" | "text";

export interface Track {
  id: string;
  kind: TrackKind;
  /** Display label, e.g. "Video 1". */
  name: string;
  /** Per-track volume 0..1 (audio + video tracks only). */
  volume: number;
  muted: boolean;
  /** Render order. Lower = below in the visual stack. */
  zIndex: number;
  clipIds: string[];
}

/**
 * A single keyframe for animated transforms. `tSec` is relative to the clip
 * start. The preview interpolates xPct/yPct/scale/rotation/tilt linearly
 * between the surrounding keyframes; when a clip has no keyframes, its static
 * transform fields are used instead.
 */
export interface Keyframe {
  /** Time within the clip, in seconds from clip start. */
  tSec: number;
  xPct: number;
  yPct: number;
  scale: number;
  /** In-plane rotation in degrees (rotateZ). */
  rotation: number;
  /** 3D forward/back tilt in degrees (rotateX). */
  tilt: number;
  /** 0..1, video/image clips (#76). Missing = the clip's static `opacity`. */
  opacity?: number;
}

/**
 * A single playback-speed keyframe (#76). `tSec` is relative to the clip start
 * on the timeline; the speed ramps linearly between keyframes.
 */
export interface SpeedKeyframe {
  tSec: number;
  /** 1 = normal, 2 = twice as fast. */
  speed: number;
}

/**
 * A single volume keyframe for an audio/video clip. `tSec` is relative to the
 * clip start, and `volume` is the same 0..MAX_VOLUME multiplier as the clip's
 * static `volume`. Kept separate from `Keyframe` because volume animates on
 * audio clips, which have no transform at all.
 */
export interface VolumeKeyframe {
  /** Time within the clip, in seconds from clip start. */
  tSec: number;
  /** 0 = silent, 1 = unity, above 1 = boost. */
  volume: number;
}

/** Cross-clip transition types (blended over the incoming clip's lead-in). */
export type TransitionType = "crossfade" | "wipe";

export interface ClipTransition {
  type: TransitionType;
  /** Lead-in length in seconds — how long the blend with the previous clip lasts. */
  durationSec: number;
}

export interface ClipBase {
  id: string;
  trackId: string;
  /** Position on the timeline in seconds. */
  startSec: number;
  /** Duration on the timeline in seconds. */
  durationSec: number;
  /** Where in the source this clip starts (for trims), in seconds. */
  sourceInSec: number;
  /** Optional X/Y/Zoom/Rotation/Tilt keyframes, sorted by tSec. */
  keyframes?: Keyframe[];
  /**
   * Optional transition INTO this clip from the previous clip on the same
   * track. During the first `durationSec` the preview cross-renders the two.
   */
  transition?: ClipTransition;
}

/**
 * On-stage placement shared by visible clips (media + text). Center of the
 * element as a percentage of the stage (50/50 = centered); `scale` is a
 * multiplier (1 = natural size / object-contain fit).
 */
export interface Transform {
  xPct: number;
  yPct: number;
  scale: number;
  /** In-plane rotation in degrees (rotateZ). */
  rotation: number;
  /** 3D forward/back tilt in degrees (rotateX, with perspective). */
  tilt: number;
}

export interface MediaClip extends ClipBase, Transform {
  kind: "video" | "audio" | "image";
  mediaId: string;
  /** 0..1, applies to video/image. */
  opacity: number;
  /** 0..1, applies to video/audio. */
  volume: number;
  /**
   * Optional volume keyframes, sorted by tSec. When present they REPLACE
   * `volume` for playback and export (interpolated, clamped at both ends) —
   * same contract as `keyframes` vs. the static transform fields. Lets a track
   * fade in or duck under speech without being cut into pieces.
   */
  volumeKeyframes?: VolumeKeyframe[];
  /**
   * Playback speed multiplier for video/audio (1 = normal, 2 = twice as fast,
   * 0.5 = half speed). Changing it rescales the clip's timeline duration.
   * Undefined = 1. Use `sourceOffsetAt` / `sourceSpan` in lib/clips to turn
   * clip time into source time: `speedKeyframes` can vary it.
   */
  speed?: number;
  /** Optional speed keyframes, sorted by tSec. When present they REPLACE `speed`. */
  speedKeyframes?: SpeedKeyframe[];
  /**
   * When speeding/slowing, keep the original pitch (true, default) or let the
   * pitch rise/fall with the speed like a tape (false).
   */
  pitchPreserved?: boolean;
  /**
   * Per-clip muted audio-stream indices (for multi-audio sources). Lives on the
   * clip — not the shared MediaItem — so two clips of the same media (e.g. a
   * copy/paste) can mute different streams independently.
   */
  mutedTracks?: number[];
  /**
   * Percent (0..99) trimmed off each edge of the clip's on-stage box, applied
   * after the object-contain fit — so cropping 25% off the right keeps the
   * same effective proportion whether the source is a video or an image.
   * Undefined (or all-zero) = uncropped. Video/image clips only; text clips
   * don't support cropping.
   */
  crop?: {
    left: number;
    right: number;
    top: number;
    bottom: number;
  };
}

export interface TextClip extends ClipBase, Transform {
  kind: "text";
  text: string;
  fontFamily: string;
  fontSizePx: number;
  color: string;
}

export type Clip = MediaClip | TextClip;

export type AspectRatio = "16:9" | "9:16" | "1:1" | "4:3" | "21:9";

export type LibraryFilter =
  | "project-bin"
  | "uploads"
  | "twitch"
  | "nas"
  | "exports"
  | "videos"
  | "images"
  | "audio"
  | "text"
  | "transitions"
  | "extras"
  | "backgrounds";

// ── UI preferences (app-global, not per-project) ────────────────────────────

export type ThemeMode = "light" | "dark" | "system";
/** How position values are shown/edited in the Inspector. */
export type PositionUnit = "percent" | "pixels";

export interface PanelSizes {
  /** Media library column width in px. */
  libraryPx: number;
  /** Inspector column width in px. */
  inspectorPx: number;
  /** Timeline panel height in px. */
  timelinePx: number;
}

/** Auto-save + automatic version-snapshot behavior (configurable in Settings). */
export interface AutosavePrefs {
  /** Master switch for the debounced disk auto-save. */
  enabled: boolean;
  /** How long to wait after the last edit before writing, in ms. */
  debounceMs: number;
  /** Whether auto-save also drops periodic version-history commits. */
  versionsEnabled: boolean;
  /** Minimum minutes between automatic version commits. */
  versionIntervalMin: number;
}

export interface UiPrefs {
  theme: ThemeMode;
  positionUnit: PositionUnit;
  /** Command id → key combo (e.g. "ctrl+shift+z"). Overrides defaults. */
  customShortcuts: Record<string, string>;
  panelSizes: PanelSizes;
  autosave: AutosavePrefs;
  /** Timeline zoom (Alt+wheel and the zoom slider) anchors on the playhead
   *  instead of the mouse pointer / view centre. */
  zoomToPlayhead: boolean;
  /** Show the library rail's tab names; off collapses it to icons only. */
  sidebarLabels: boolean;
  /** The playhead snaps to clip edges (and clips snap to the playhead). */
  snapPlayhead: boolean;
  /** Whether the keyframe editor panel below the preview is expanded. */
  keyframeEditorOpen: boolean;
  /**
   * Collaboration downloads: true keeps media fetched from collaborators in
   * WeEdit's own cache folder; false saves it, under its real name, into
   * `collabMediaDir` so it stays on your drive like any other footage (#55).
   */
  collabMediaTemp: boolean;
  /** Folder for collaboration downloads when `collabMediaTemp` is off. */
  collabMediaDir: string | null;
  /** Send the anonymous "this install was used" ping behind the website's user counter. */
  shareUsageStats: boolean;
  /** Play big local videos from a small editing copy (proxy) in the preview. */
  useLocalProxies: boolean;
  /** Most CPU that making those copies may use, in percent of the whole CPU (#70). */
  optimizeCpuPercent: number;
  /** whisper.cpp CLI for auto-captions; null = look on PATH. */
  whisperPath: string | null;
  /** Caption language code ("auto", "en", "de"…). */
  captionLanguage: string;
  /** TwitchDownloaderCLI for chat replay / chat highlights; null = look on PATH. */
  twitchDownloaderPath: string | null;
  /** Notify (sound + system notification) for collaborators' chat messages (#62). */
  notifyChat: boolean;
  /** Notify when an export finishes or fails (#62). */
  notifyExport: boolean;
  /** Which sound notifications play: a built-in one, "custom" or "none". */
  notifySound: "chime" | "pop" | "ding" | "bell" | "none" | "custom";
  /** Audio file played when `notifySound` is "custom" (desktop). */
  notifySoundPath: string | null;
  /** Notification sound volume, 0..1. */
  notifyVolume: number;
  /** Cards per row in the media bin and library tabs, 2..8 (#60). */
  libraryColumns: number;
}

/** A named point on the timeline (chapter starts, notes, highlights). */
export interface Marker {
  id: string;
  sec: number;
  label: string;
  /** Hex colour; markers added from Twitch chat spikes use a distinct one. */
  color?: string;
  /**
   * Set on markers that came from a recording (#74): the clip they belong to
   * and their moment in its file. They move along with that clip.
   */
  clipId?: string;
  mediaId?: string;
  sourceSec?: number;
}

export interface ProjectMeta {
  /**
   * Text tracks layer with the video and image tracks by their place in the
   * track list (#72). Missing on projects from before that, when all text was
   * drawn on top of everything.
   */
  textLayers?: boolean;
  /** Timeline markers, sorted by time. Doubles as YouTube chapters. */
  markers?: Marker[];
  name: string;
  aspectRatio: AspectRatio;
  /** Project frame rate. Used for snapping & export. */
  fps: number;
  /** Render canvas size in pixels. */
  width: number;
  height: number;
  createdAt: number;
  updatedAt: number;
}
