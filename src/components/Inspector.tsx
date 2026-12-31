import { AudioLines, Diamond, MousePointerSquareDashed, Pencil, SlidersHorizontal, Volume2, VolumeX, X } from "lucide-react";
import { useState } from "react";
import { KeyframesTab } from "@/components/KeyframeEditor";
import { NumberField } from "@/components/ui/NumberField";
import {
  KEYFRAME_EPSILON,
  MAX_CLIP_SPEED,
  MAX_SCALE,
  MAX_TRANSITION_SEC,
  MIN_CLIP_SPEED,
  MIN_SCALE,
  TEXT_CHAR_LIMIT,
  audioStreamName,
  clampCropPct,
  pctToPx,
  previousClipOnTrack,
  pxToPct,
  resolveOpacity,
  resolveSpeed,
  resolveTransform,
  resolveVolume,
} from "@/lib/clips";
import { MAX_VOLUME } from "@/lib/audioGain";
import { useEditor } from "@/state/editor";
import { usePrefs } from "@/state/prefs";
import type { AudioTrackInfo, Clip, MediaClip, TextClip, TransitionType } from "@/types";

// Right-hand properties panel for the single selected clip. This is the home
// for all clip editing — text content/style, opacity/volume, per-source audio
// track mute, and on-stage transform (position + scale). It replaces the old
// Timeline-toolbar dropdowns.

export function Inspector() {
  // Stable single-clip selector (returns one clip or null) — required by
  // useSyncExternalStore; never return a freshly-built array from a selector.
  const clip = useEditor((s): Clip | null => {
    if (s.selectedClipIds.length !== 1) return null;
    return s.clips[s.selectedClipIds[0]] ?? null;
  });
  const selectedCount = useEditor((s) => s.selectedClipIds.length);
  const [tab, setTab] = useState<"properties" | "keyframes">("properties");

  return (
    <aside className="h-full w-full flex flex-col bg-we-panel border-l border-we-border min-w-0">
      <div className="h-12 shrink-0 flex items-end gap-1 px-2 border-b border-we-border" role="tablist">
        <InspectorTab icon={SlidersHorizontal} label="Properties" active={tab === "properties"} onClick={() => setTab("properties")} />
        <InspectorTab icon={Diamond} label="Keyframes" active={tab === "keyframes"} onClick={() => setTab("keyframes")} />
      </div>
      <div className="flex-1 overflow-auto">
        {tab === "keyframes" ? (
          <KeyframesTab clip={clip} />
        ) : clip ? (
          <ClipInspector clip={clip} />
        ) : (
          <Empty count={selectedCount} />
        )}
      </div>
    </aside>
  );
}

function InspectorTab({
  icon: Icon,
  label,
  active,
  onClick,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={[
        "h-10 inline-flex items-center gap-2 px-3 text-sm font-medium border-b-2 -mb-px transition-colors",
        active ? "border-we-teal text-we-ink" : "border-transparent text-we-muted hover:text-we-ink",
      ].join(" ")}
    >
      <Icon className={["w-4 h-4", active ? "text-we-teal" : ""].join(" ")} />
      {label}
    </button>
  );
}

function Empty({ count }: { count: number }) {
  return (
    <div className="h-full grid place-items-center text-center px-6 text-we-muted">
      <div className="flex flex-col items-center gap-2">
        <MousePointerSquareDashed className="w-8 h-8" />
        <p className="text-sm">
          {count > 1 ? "Select a single clip to edit its properties." : "Select a clip to edit its properties."}
        </p>
      </div>
    </div>
  );
}

function ClipInspector({ clip }: { clip: Clip }) {
  return (
    <div className="p-4 flex flex-col gap-5">
      <KindBadge clip={clip} />
      {clip.kind === "text" ? <TextProps clip={clip} /> : <MediaProps clip={clip} />}
      {(clip.kind === "video" || clip.kind === "image") && <CropProps clip={clip} />}
      {clip.kind !== "audio" && <TransformProps clip={clip} />}
      {clip.kind !== "audio" && <KeyframeProps clip={clip} />}
      {clip.kind !== "image" && clip.kind !== "text" && <VolumeKeyframeProps clip={clip} />}
      {clip.kind !== "image" && clip.kind !== "text" && <SpeedKeyframeProps clip={clip} />}
      {(clip.kind === "video" || clip.kind === "image") && <TransitionProps clip={clip} />}
    </div>
  );
}

function TransitionProps({ clip }: { clip: MediaClip }) {
  const updateClip = useEditor((s) => s.updateClip);
  const pushHistory = useEditor((s) => s.pushHistory);
  const hasPrev = useEditor((s) => previousClipOnTrack(s.clips, clip) != null);
  const tr = clip.transition;
  const type: TransitionType | "none" = tr?.type ?? "none";
  const dur = tr?.durationSec ?? 0.5;

  const setType = (val: TransitionType | "none") => {
    pushHistory();
    if (val === "none") updateClip(clip.id, { transition: undefined });
    else updateClip(clip.id, { transition: { type: val, durationSec: dur } });
  };

  return (
    <section className="flex flex-col gap-3 border-t border-we-border pt-4">
      <SectionTitle>Transition (in)</SectionTitle>
      {!hasPrev ? (
        <p className="text-[11px] text-we-muted leading-4">
          Place this clip right after another clip on the same track to add a transition into it.
        </p>
      ) : (
        <>
          <label className="flex flex-col gap-1 text-xs text-we-ink">
            <span className="text-we-muted">Type</span>
            <select
              value={type}
              onChange={(e) => setType(e.target.value as TransitionType | "none")}
              className="we-input"
            >
              <option value="none">None</option>
              <option value="crossfade">Crossfade</option>
              <option value="wipe">Wipe (left → right)</option>
            </select>
          </label>
          {tr && (
            <NumberField
              label="Duration"
              value={dur}
              min={0.1}
              max={MAX_TRANSITION_SEC}
              step={0.1}
              decimals={1}
              suffix="s"
              onCommitStart={pushHistory}
              onChange={(v) => updateClip(clip.id, { transition: { ...tr, durationSec: v } })}
            />
          )}
        </>
      )}
    </section>
  );
}

function KindBadge({ clip }: { clip: Clip }) {
  const label =
    clip.kind === "text" ? "Text" : clip.kind === "image" ? "Image" : clip.kind === "audio" ? "Audio" : "Video";
  return (
    <div className="text-[11px] uppercase tracking-wide text-we-muted">{label} clip</div>
  );
}

// ── Sections ─────────────────────────────────────────────────────────────────

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <div className="text-xs font-semibold text-we-ink">{children}</div>;
}

function CropProps({ clip }: { clip: MediaClip }) {
  const updateClip = useEditor((s) => s.updateClip);
  const pushHistory = useEditor((s) => s.pushHistory);
  const crop = clip.crop ?? { left: 0, right: 0, top: 0, bottom: 0 };
  const hasCrop = crop.left > 0 || crop.right > 0 || crop.top > 0 || crop.bottom > 0;

  const setEdge = (edge: "left" | "right" | "top" | "bottom", v: number) => {
    updateClip(clip.id, { crop: { ...crop, [edge]: clampCropPct(v) } });
  };

  return (
    <section className="flex flex-col gap-3 border-t border-we-border pt-4">
      <div className="flex items-center justify-between">
        <SectionTitle>Crop</SectionTitle>
        {hasCrop && (
          <button
            onClick={() => {
              pushHistory();
              updateClip(clip.id, { crop: undefined });
            }}
            className="text-[11px] text-we-muted hover:text-we-ink"
          >
            Reset
          </button>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <NumberField
          label="Left"
          value={crop.left}
          min={0}
          max={99}
          suffix="%"
          resetTo={0}
          onCommitStart={pushHistory}
          onChange={(v) => setEdge("left", v)}
        />
        <NumberField
          label="Right"
          value={crop.right}
          min={0}
          max={99}
          suffix="%"
          resetTo={0}
          onCommitStart={pushHistory}
          onChange={(v) => setEdge("right", v)}
        />
        <NumberField
          label="Top"
          value={crop.top}
          min={0}
          max={99}
          suffix="%"
          resetTo={0}
          onCommitStart={pushHistory}
          onChange={(v) => setEdge("top", v)}
        />
        <NumberField
          label="Bottom"
          value={crop.bottom}
          min={0}
          max={99}
          suffix="%"
          resetTo={0}
          onCommitStart={pushHistory}
          onChange={(v) => setEdge("bottom", v)}
        />
      </div>
      <p className="text-[10px] text-we-muted leading-4">
        Trims the visible edges of this clip. Two overlapping clips cropped to
        opposite halves make a split-screen.
      </p>
    </section>
  );
}

function TransformProps({ clip }: { clip: MediaClip | TextClip }) {
  const setTransform = useEditor((s) => s.setTransformAtPlayhead);
  const pushHistory = useEditor((s) => s.pushHistory);
  const unit = usePrefs((s) => s.positionUnit);
  const frameW = useEditor((s) => s.project.width);
  const frameH = useEditor((s) => s.project.height);
  const playheadSec = useEditor((s) => s.playheadSec);
  const pixels = unit === "pixels";
  // Show the resolved transform at the playhead so keyframed clips read live.
  const tf = resolveTransform(clip, playheadSec);

  return (
    <section className="flex flex-col gap-3 border-t border-we-border pt-4">
      <SectionTitle>Transform</SectionTitle>
      <NumberField
        label={`X position${pixels ? " (px)" : ""}`}
        value={pixels ? pctToPx(tf.xPct, frameW) : tf.xPct}
        min={pixels ? Math.round(-0.5 * frameW) : -50}
        max={pixels ? Math.round(1.5 * frameW) : 150}
        step={pixels ? 1 : 0.1}
        decimals={pixels ? 0 : 1}
        suffix={pixels ? "px" : "%"}
        resetTo={pixels ? pctToPx(50, frameW) : 50}
        onCommitStart={pushHistory}
        onChange={(v) => setTransform(clip.id, { xPct: pixels ? pxToPct(v, frameW) : v })}
      />
      <NumberField
        label={`Y position${pixels ? " (px)" : ""}`}
        value={pixels ? pctToPx(tf.yPct, frameH) : tf.yPct}
        min={pixels ? Math.round(-0.5 * frameH) : -50}
        max={pixels ? Math.round(1.5 * frameH) : 150}
        step={pixels ? 1 : 0.1}
        decimals={pixels ? 0 : 1}
        suffix={pixels ? "px" : "%"}
        resetTo={pixels ? pctToPx(50, frameH) : 50}
        onCommitStart={pushHistory}
        onChange={(v) => setTransform(clip.id, { yPct: pixels ? pxToPct(v, frameH) : v })}
      />
      <NumberField
        label="Scale / zoom"
        value={Math.round(tf.scale * 100)}
        min={Math.round(MIN_SCALE * 100)}
        max={Math.round(MAX_SCALE * 100)}
        step={1}
        suffix="%"
        resetTo={100}
        onCommitStart={pushHistory}
        onChange={(v) => setTransform(clip.id, { scale: v / 100 })}
      />
      <NumberField
        label="Rotation"
        value={Math.round(tf.rotation)}
        min={-180}
        max={180}
        step={1}
        suffix="°"
        resetTo={0}
        onCommitStart={pushHistory}
        onChange={(v) => setTransform(clip.id, { rotation: v })}
      />
      <NumberField
        label="Tilt (3D)"
        value={Math.round(tf.tilt)}
        min={-80}
        max={80}
        step={1}
        suffix="°"
        resetTo={0}
        onCommitStart={pushHistory}
        onChange={(v) => setTransform(clip.id, { tilt: v })}
      />
    </section>
  );
}

function KeyframeProps({ clip }: { clip: MediaClip | TextClip }) {
  const addKeyframe = useEditor((s) => s.addKeyframeAtPlayhead);
  const removeKeyframe = useEditor((s) => s.removeKeyframe);
  const clearKeyframes = useEditor((s) => s.clearKeyframes);
  const setPlayhead = useEditor((s) => s.setPlayhead);
  const playheadSec = useEditor((s) => s.playheadSec);
  const kfs = clip.keyframes ?? [];
  // Which keyframe (if any) the playhead currently sits on — so its row reads
  // as active and the Properties panel is editing exactly that keyframe.
  const localT = playheadSec - clip.startSec;

  return (
    <section className="flex flex-col gap-2 border-t border-we-border pt-4">
      <div className="flex items-center justify-between">
        <SectionTitle>
          Keyframes (X / Y / Zoom / Rot / Tilt{clip.kind === "text" ? "" : " / Opacity"})
        </SectionTitle>
        {kfs.length > 0 && (
          <button onClick={() => clearKeyframes(clip.id)} className="text-[11px] text-we-muted hover:text-we-ink">
            Clear
          </button>
        )}
      </div>
      <button
        onClick={() => addKeyframe(clip.id)}
        className="we-btn justify-center border border-we-border"
        title="Capture the current position, zoom and opacity as a keyframe at the playhead"
      >
        <Diamond className="w-4 h-4 text-we-teal" />
        Add keyframe at playhead
      </button>
      {kfs.length > 0 && (
        <ul className="flex flex-col gap-1">
          {kfs.map((k, i) => {
            const active = Math.abs(k.tSec - localT) <= KEYFRAME_EPSILON;
            return (
              <li
                key={i}
                className={[
                  "flex items-center justify-between gap-2 text-xs px-2 py-1 rounded",
                  active ? "bg-we-teal/15 text-we-ink" : "text-we-muted hover:bg-we-hover",
                ].join(" ")}
              >
                <button
                  onClick={() => setPlayhead(clip.startSec + k.tSec)}
                  className="flex-1 min-w-0 text-left tabular-nums truncate"
                  title="Jump the playhead here to edit this keyframe in Properties"
                >
                  {k.tSec.toFixed(2)}s · {Math.round(k.xPct)},{Math.round(k.yPct)} · {Math.round(k.scale * 100)}% · {Math.round(k.rotation)}°/{Math.round(k.tilt)}°
                  {clip.kind !== "text" && ` · ${Math.round((k.opacity ?? clip.opacity) * 100)}% op`}
                </button>
                <button onClick={() => removeKeyframe(clip.id, i)} className="text-we-muted hover:text-red-500 shrink-0" title="Remove keyframe">
                  <X className="w-3.5 h-3.5" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-[10px] text-we-muted leading-4">
        Add 2+ keyframes at different playhead times to animate. Click a keyframe to jump the playhead there; editing the transform{clip.kind === "text" ? "" : " or opacity"} then updates that keyframe.
      </p>
    </section>
  );
}

// Volume over time for audio/video clips. Mirrors KeyframeProps, but on its own
// because audio clips have no transform section to hang it off (#40): a music
// bed can now fade up or duck under speech instead of being razored into pieces
// with a different static volume on each one.
function VolumeKeyframeProps({ clip }: { clip: MediaClip }) {
  const add = useEditor((s) => s.addVolumeKeyframeAtPlayhead);
  const remove = useEditor((s) => s.removeVolumeKeyframe);
  const clear = useEditor((s) => s.clearVolumeKeyframes);
  return (
    <ValueKeyframes
      clip={clip}
      name="volume"
      keys={(clip.volumeKeyframes ?? []).map((k) => ({ tSec: k.tSec, value: k.volume }))}
      onAdd={() => add(clip.id)}
      onRemove={(i) => remove(clip.id, i)}
      onClear={() => clear(clip.id)}
      emptyHint="Add 2+ keyframes at different playhead times to fade the volume over the clip."
      hint="Volume now follows these keyframes; the Volume field above edits the one at the playhead."
    />
  );
}

// Speed over time (#76): run normally, then ramp into slow motion or a
// fast-forward and back.
function SpeedKeyframeProps({ clip }: { clip: MediaClip }) {
  const add = useEditor((s) => s.addSpeedKeyframeAtPlayhead);
  const remove = useEditor((s) => s.removeSpeedKeyframe);
  const clear = useEditor((s) => s.clearSpeedKeyframes);
  return (
    <ValueKeyframes
      clip={clip}
      name="speed"
      keys={(clip.speedKeyframes ?? []).map((k) => ({ tSec: k.tSec, value: k.speed }))}
      onAdd={() => add(clip.id)}
      onRemove={(i) => remove(clip.id, i)}
      onClear={() => clear(clip.id)}
      emptyHint="Add 2+ keyframes at different playhead times, then change the Speed field above at each to speed up or slow down over the clip."
      hint="Speed now follows these keyframes; the Speed field above edits the one at the playhead. The clip gets longer or shorter to keep the same footage."
    />
  );
}

/** Add / list / remove keyframes of a single percentage (volume, speed). */
function ValueKeyframes({
  clip,
  name,
  keys,
  onAdd,
  onRemove,
  onClear,
  emptyHint,
  hint,
}: {
  clip: MediaClip;
  name: string;
  keys: { tSec: number; value: number }[];
  onAdd: () => void;
  onRemove: (index: number) => void;
  onClear: () => void;
  emptyHint: string;
  hint: string;
}) {
  const setPlayhead = useEditor((s) => s.setPlayhead);
  const playheadSec = useEditor((s) => s.playheadSec);
  const localT = playheadSec - clip.startSec;
  const overClip = localT >= -KEYFRAME_EPSILON && localT <= clip.durationSec + KEYFRAME_EPSILON;

  return (
    <section className="flex flex-col gap-2 border-t border-we-border pt-4">
      <div className="flex items-center justify-between">
        <SectionTitle>{name[0].toUpperCase() + name.slice(1)} keyframes</SectionTitle>
        {keys.length > 0 && (
          <button onClick={onClear} className="text-[11px] text-we-muted hover:text-we-ink">
            Clear
          </button>
        )}
      </div>
      <button
        onClick={onAdd}
        disabled={!overClip}
        className={[
          "we-btn justify-center border border-we-border",
          overClip ? "" : "opacity-40 cursor-not-allowed",
        ].join(" ")}
        title={
          overClip
            ? `Capture the current ${name} as a keyframe at the playhead`
            : "Move the playhead over this clip to add a keyframe"
        }
      >
        <Diamond className="w-4 h-4 text-we-teal" />
        Add {name} keyframe
      </button>
      {keys.length > 0 && (
        <ul className="flex flex-col gap-1">
          {keys.map((k, i) => {
            const active = Math.abs(k.tSec - localT) <= KEYFRAME_EPSILON;
            return (
              <li
                key={i}
                className={[
                  "flex items-center justify-between gap-2 text-xs px-2 py-1 rounded",
                  active ? "bg-we-teal/15 text-we-ink" : "text-we-muted hover:bg-we-hover",
                ].join(" ")}
              >
                <button
                  onClick={() => setPlayhead(clip.startSec + k.tSec)}
                  className="flex-1 min-w-0 text-left tabular-nums truncate"
                  title={`Jump the playhead here to edit this keyframe's ${name} above`}
                >
                  {k.tSec.toFixed(2)}s · {Math.round(k.value * 100)}%
                </button>
                <button
                  onClick={() => onRemove(i)}
                  className="text-we-muted hover:text-red-500 shrink-0"
                  title="Remove keyframe"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-[10px] text-we-muted leading-4">{keys.length > 0 ? hint : emptyHint}</p>
    </section>
  );
}

function MediaProps({ clip }: { clip: MediaClip }) {
  const updateClip = useEditor((s) => s.updateClip);
  const pushHistory = useEditor((s) => s.pushHistory);
  const detachAudio = useEditor((s) => s.detachAudio);
  const setSpeedAtPlayhead = useEditor((s) => s.setSpeedAtPlayhead);
  const setTransformAtPlayhead = useEditor((s) => s.setTransformAtPlayhead);
  const media = useEditor((s) => s.media.find((m) => m.id === clip.mediaId) ?? null);
  const pitchPreserved = clip.pitchPreserved ?? true;

  const setVolumeAtPlayhead = useEditor((s) => s.setVolumeAtPlayhead);
  const playheadSec = useEditor((s) => s.playheadSec);
  const volumeAtPlayhead = resolveVolume(clip, playheadSec);
  const muted = clip.mutedTracks ?? [];
  const setStreamName = useEditor((s) => s.setMediaAudioTrackName);
  const toggleTrackMute = (index: number) => {
    const next = muted.includes(index) ? muted.filter((i) => i !== index) : [...muted, index];
    pushHistory();
    updateClip(clip.id, { mutedTracks: next });
  };

  return (
    <section className="flex flex-col gap-3">
      <SectionTitle>Clip</SectionTitle>
      {clip.kind !== "audio" && (
        <NumberField
          label="Opacity"
          value={Math.round(resolveOpacity(clip, playheadSec) * 100)}
          min={0}
          max={100}
          suffix="%"
          resetTo={100}
          onCommitStart={pushHistory}
          onChange={(v) => setTransformAtPlayhead(clip.id, { opacity: v / 100 })}
        />
      )}
      {clip.kind !== "image" && (
        <>
          {/* Shows the volume AT THE PLAYHEAD so a keyframed clip reads live, and
              writes back into the keyframe the playhead is on — the same
              contract the transform fields have. */}
          <NumberField
            label="Volume"
            value={Math.round(volumeAtPlayhead * 100)}
            min={0}
            max={MAX_VOLUME * 100}
            suffix="%"
            resetTo={100}
            onCommitStart={pushHistory}
            onChange={(v) => setVolumeAtPlayhead(clip.id, v / 100)}
          />
          {volumeAtPlayhead > 1 && (
            <div className="text-[10px] text-we-muted leading-4 -mt-1">
              Above 100% boosts this clip louder than its source.
            </div>
          )}
        </>
      )}
      {clip.kind !== "image" && (
        <>
          <NumberField
            label="Speed"
            value={Math.round(resolveSpeed(clip, playheadSec) * 100)}
            min={MIN_CLIP_SPEED * 100}
            max={MAX_CLIP_SPEED * 100}
            step={5}
            suffix="%"
            resetTo={100}
            onCommitStart={pushHistory}
            onChange={(v) => setSpeedAtPlayhead(clip.id, v / 100)}
          />
          <label className="flex items-center gap-2 text-xs text-we-ink -mt-1">
            <input
              type="checkbox"
              checked={pitchPreserved}
              onChange={() => {
                pushHistory();
                updateClip(clip.id, { pitchPreserved: !pitchPreserved });
              }}
              className="accent-we-teal"
            />
            Keep original pitch
          </label>
        </>
      )}
      {media?.audioTracks && media.audioTracks.length >= 1 && (
        <div className="flex flex-col gap-1.5">
          <SectionTitle>Audio tracks ({media.audioTracks.length})</SectionTitle>
          {media.audioTracks.map((t) => (
            <TrackMuteRow
              key={t.index}
              label={trackDisplayName(t)}
              muted={muted.includes(t.index)}
              onToggle={() => toggleTrackMute(t.index)}
              onRename={() => {
                const current = audioStreamName(t);
                const next = window.prompt(`Name for track ${t.index + 1} (e.g. Mic, Game, Discord)`, current);
                if (next != null) setStreamName(media.id, t.index, next);
              }}
            />
          ))}
          <div className="text-[10px] text-we-muted leading-4">
            Mutes only this clip — copies of the same media stay independent.
            Names apply to every clip of this file and are what Auto-label uses.
          </div>
        </div>
      )}
      {clip.kind === "video" && (
        <button
          onClick={() => detachAudio(clip.id)}
          className="we-btn justify-center border border-we-border mt-1"
          title="Split this clip's audio onto its own audio track"
        >
          <AudioLines className="w-4 h-4 text-we-teal" />
          Detach audio
        </button>
      )}
    </section>
  );
}

function TextProps({ clip }: { clip: TextClip }) {
  const updateClip = useEditor((s) => s.updateClip);
  const pushHistory = useEditor((s) => s.pushHistory);
  const remaining = TEXT_CHAR_LIMIT - clip.text.length;

  return (
    <section className="flex flex-col gap-3">
      <SectionTitle>Text</SectionTitle>
      <label className="flex flex-col gap-1 text-xs text-we-ink">
        <div className="flex items-center justify-between">
          <span className="text-we-muted">Content</span>
          <span className={["text-[10px] tabular-nums", remaining <= 20 ? "text-red-500" : "text-we-muted"].join(" ")}>
            {clip.text.length} / {TEXT_CHAR_LIMIT}
          </span>
        </div>
        <textarea
          value={clip.text}
          maxLength={TEXT_CHAR_LIMIT}
          onFocus={pushHistory}
          onChange={(e) => updateClip(clip.id, { text: e.target.value.slice(0, TEXT_CHAR_LIMIT) })}
          rows={3}
          className="we-input resize-none"
        />
      </label>

      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-1 text-xs text-we-ink">
          <span className="text-we-muted">Font</span>
          <select
            value={clip.fontFamily}
            onMouseDown={pushHistory}
            onChange={(e) => updateClip(clip.id, { fontFamily: e.target.value })}
            className="we-input"
          >
            {FONT_OPTIONS.map((f) => (
              <option key={f.value} value={f.value}>{f.label}</option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-we-ink">
          <span className="text-we-muted">Size (px)</span>
          <input
            type="number"
            min={8}
            max={400}
            value={clip.fontSizePx}
            onFocus={pushHistory}
            onChange={(e) => updateClip(clip.id, { fontSizePx: parseInt(e.target.value, 10) || 0 })}
            className="we-input"
          />
        </label>
      </div>

      <label className="flex flex-col gap-1 text-xs text-we-ink">
        <span className="text-we-muted">Color</span>
        <div className="flex items-center gap-2">
          <input
            type="color"
            value={clip.color}
            onMouseDown={pushHistory}
            onChange={(e) => updateClip(clip.id, { color: e.target.value })}
            className="h-8 w-12 rounded border border-we-border cursor-pointer bg-we-panel"
          />
          <input
            type="text"
            value={clip.color}
            onFocus={pushHistory}
            onChange={(e) => updateClip(clip.id, { color: e.target.value })}
            className="we-input flex-1 font-mono tabular-nums"
          />
        </div>
      </label>
    </section>
  );
}

function TrackMuteRow({
  label,
  muted,
  onToggle,
  onRename,
}: {
  label: string;
  muted: boolean;
  onToggle: () => void;
  onRename: () => void;
}) {
  return (
    <div className="group flex items-center rounded hover:bg-we-hover">
      <button onClick={onToggle} className="flex-1 min-w-0 flex items-center gap-2 px-2 py-1 text-xs text-left">
        {muted ? <VolumeX className="w-4 h-4 text-we-muted" /> : <Volume2 className="w-4 h-4 text-we-teal" />}
        <span className={["flex-1 truncate", muted ? "text-we-muted line-through" : "text-we-ink"].join(" ")}>
          {label}
        </span>
      </button>
      <button
        onClick={onRename}
        className="p-1 mr-1 rounded text-we-muted hover:text-we-ink opacity-60 group-hover:opacity-100"
        title="Rename this audio track"
        aria-label={`Rename ${label}`}
      >
        <Pencil className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

const FONT_OPTIONS = [
  { label: "Inter / system", value: "Inter, system-ui, sans-serif" },
  { label: "Arial / Helvetica", value: "Arial, Helvetica, sans-serif" },
  { label: "Times serif", value: "'Times New Roman', Times, serif" },
  { label: "Georgia serif", value: "Georgia, serif" },
  { label: "Courier mono", value: "'Courier New', Courier, monospace" },
  { label: "Impact (display)", value: "Impact, Haettenschweiler, sans-serif" },
  { label: "Comic (casual)", value: "'Comic Sans MS', cursive, sans-serif" },
  { label: "Trebuchet", value: "'Trebuchet MS', sans-serif" },
];

function trackDisplayName(t: AudioTrackInfo): string {
  const parts: string[] = [`Track ${t.index + 1}`];
  const named = audioStreamName(t);
  if (named) parts.push(named);
  if (t.codec || t.channels) {
    const tech = [t.codec, t.channels ? `${t.channels}ch` : null].filter(Boolean).join(" · ");
    if (tech) parts.push(`· ${tech}`);
  }
  return parts.join(" ");
}
