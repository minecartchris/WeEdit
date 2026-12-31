import { ArrowLeftToLine, ArrowRightToLine, AudioLines, Captions, FileText, FolderSearch, MessageSquareText, Music, Pencil, Scissors, Trash2, VolumeX } from "lucide-react";
import { saveCaptionsSrt, useTools } from "@/lib/aiTools";
import { useTwitchChatDialog } from "@/lib/twitchChat";
import { isTauri } from "@/lib/platform";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ContextMenu, ContextMenuItem } from "@/components/ui/ContextMenu";
import {
  MIN_CLIP_DURATION,
  TEXT_CHAR_LIMIT,
  clampClipStart,
  clipTimeAt,
  clipEdgeAnchors,
  clipNoOverlapWindow,
  groupMoveWindow,
  shiftKeyframes,
  snapDelta,
  snapToAnchors,
  sourceOffsetAt,
  trackAcceptsClipKind,
} from "@/lib/clips";
import { useCollab } from "@/state/collab";
import { useEditor } from "@/state/editor";
import { usePrefs } from "@/state/prefs";
import { Filmstrip } from "@/components/Filmstrip";
import { useWaveform } from "@/lib/waveform";
import { replaceMediaFile } from "@/lib/relink";
import { useIsMediaMissing } from "@/state/missingMedia";
import type { Clip, MediaClip, MediaItem, TextClip, Track } from "@/types";

interface ClipBlockProps {
  clip: Clip;
  pxPerSec: number;
}

// One clip block on a timeline track. Handles selection click, body drag for
// repositioning, edge handles for trimming, double-click to edit text, and
// right-click for the per-clip context menu (delete / split / properties).
export function ClipBlock({ clip, pxPerSec }: ClipBlockProps) {
  const isSelected = useEditor((s) => s.selectedClipIds.includes(clip.id));
  // Collaborators who have this clip selected — shown so two people don't
  // unknowingly edit the same clip at once.
  const peersRecord = useCollab((s) => s.peers);
  const editingPeers = useMemo(
    () => Object.values(peersRecord).filter((p) => p.selectedClipIds.includes(clip.id)),
    [peersRecord, clip.id],
  );
  const selectClip = useEditor((s) => s.selectClip);
  const updateClip = useEditor((s) => s.updateClip);
  const pushHistory = useEditor((s) => s.pushHistory);
  const removeClip = useEditor((s) => s.removeClip);
  const moveClipToTrack = useEditor((s) => s.moveClipToTrack);
  const updateClips = useEditor((s) => s.updateClips);
  const detachAudio = useEditor((s) => s.detachAudio);
  const splitAtPlayhead = useEditor((s) => s.splitAtPlayhead);
  const setPlayhead = useEditor((s) => s.setPlayhead);
  const media = useEditor((s) => s.media);
  const allClips = useEditor((s) => s.clips);
  const playheadSec = useEditor((s) => s.playheadSec);

  const [editingText, setEditingText] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; atSec: number } | null>(null);

  const sourceMedia: MediaItem | undefined =
    clip.kind !== "text"
      ? media.find((m) => m.id === (clip as MediaClip).mediaId)
      : undefined;
  const missing = useIsMediaMissing(sourceMedia?.id);

  // Snap targets for a drag/trim: every other clip's edges, the timeline start,
  // and — only while snapping is on — the playhead, so a cut can be lined up
  // with one made earlier (#37). `exclude` is the clip or clips being moved, so
  // they never snap to themselves.
  const collectAnchors = useCallback(
    (exclude: string | ReadonlySet<string> = clip.id): number[] => {
      const all = Object.values(allClips);
      const base = [...clipEdgeAnchors(all, exclude), 0];
      return usePrefs.getState().snapPlayhead ? [...base, playheadSec] : base;
    },
    [allClips, clip.id, playheadSec],
  );

  // ── Body drag (move along time axis) ──
  const onBodyPointerDown = (e: React.PointerEvent) => {
    if (editingText) return;
    if (e.button !== 0) return;
    // preventDefault + pointer capture stop the browser from kicking off a
    // native HTML5 drag (which would fire `dragend` instead of `pointerup`,
    // leaking our move listener so the clip "sticks" to the cursor).
    e.preventDefault();
    e.stopPropagation();

    // Dragging one clip of a multi-selection moves the whole selection, keeping
    // every clip's relative offset — the point being to slide a video and its
    // detached audio (and titles, and overlays) without them drifting apart
    // (#39). So a plain mousedown on an already-selected clip must NOT collapse
    // the selection to that one clip; it narrows on pointerup instead, if the
    // pointer never moved (i.e. it was a click, not a drag).
    const selectionAtDown = useEditor.getState().selectedClipIds;
    const inMultiSelection = selectionAtDown.length > 1 && selectionAtDown.includes(clip.id);
    if (e.shiftKey || !inMultiSelection) selectClip(clip.id, e.shiftKey);
    pushHistory();

    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture?.(e.pointerId);
    const startX = e.clientX;
    const initialStart = clip.startSec;

    // Group drag: horizontal only. Re-homing a mixed selection onto other
    // tracks has no single sensible answer (an audio clip can't follow a video
    // clip onto a video lane), and silently moving only some of them would
    // break exactly the sync this is meant to preserve.
    const groupDrag = !e.shiftKey && inMultiSelection;
    if (groupDrag) {
      const liveClips = useEditor.getState().clips;
      const groupIds = selectionAtDown.filter((id) => liveClips[id]);
      const bases = new Map(groupIds.map((id) => [id, liveClips[id].startSec]));
      const edges = [
        initialStart,
        initialStart + clip.durationSec,
        Math.min(...bases.values()),
        Math.max(...groupIds.map((id) => liveClips[id].startSec + liveClips[id].durationSec)),
      ];
      const window_ = groupMoveWindow(groupIds, liveClips);
      const anchors = collectAnchors(new Set(groupIds));
      let moved = false;

      const onGroupMove = (ev: PointerEvent) => {
        const dPx = ev.clientX - startX;
        if (Math.abs(dPx) > 3) moved = true;
        let d = dPx / pxPerSec;
        if (!ev.shiftKey) {
          // Snap on whichever edge lands closest to something: the dragged
          // clip's own, or the outer edges of the whole group (#73).
          d += snapDelta(edges.map((e) => e + d), anchors, pxPerSec);
        }
        d = Math.max(window_.min, Math.min(window_.max, d));
        const patches: Record<string, { startSec: number }> = {};
        for (const [id, base] of bases) patches[id] = { startSec: Math.max(0, base + d) };
        updateClips(patches);
      };
      const onGroupUp = () => {
        try { el.releasePointerCapture?.(e.pointerId); } catch { /* capture already lost */ }
        window.removeEventListener("pointermove", onGroupMove);
        window.removeEventListener("pointerup", onGroupUp);
        window.removeEventListener("pointercancel", onGroupUp);
        // A click (no movement) on a clip inside a multi-selection narrows the
        // selection down to it, which is what the deferred selectClip above is.
        if (!moved) selectClip(clip.id, false);
      };
      window.addEventListener("pointermove", onGroupMove);
      window.addEventListener("pointerup", onGroupUp);
      window.addEventListener("pointercancel", onGroupUp);
      return;
    }

    const anchors = collectAnchors();

    const onMove = (ev: PointerEvent) => {
      const dPx = ev.clientX - startX;
      const dSec = dPx / pxPerSec;
      let nextStart = Math.max(0, initialStart + dSec);
      if (!ev.shiftKey) nextStart = snapToAnchors(nextStart, anchors, pxPerSec);

      // Which lane is the cursor over? Move to it if it accepts this clip kind.
      const overEl = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
      const lane = overEl?.closest<HTMLElement>("[data-track-id]");
      const laneId = lane?.getAttribute("data-track-id") ?? clip.trackId;
      const laneKind = lane?.getAttribute("data-track-kind");
      const targetTrackId =
        lane && laneKind && laneAccepts(clip.kind, laneKind) ? laneId : clip.trackId;

      const sameTrack = targetTrackId === clip.trackId;
      const liveClips = useEditor.getState().clips;
      nextStart = clampClipStart(
        clip.id,
        targetTrackId,
        clip.durationSec,
        sameTrack ? initialStart : nextStart,
        nextStart,
        liveClips,
      );
      if (sameTrack) {
        updateClip(clip.id, { startSec: nextStart });
      } else {
        moveClipToTrack(clip.id, targetTrackId, nextStart);
      }
    };
    const onUp = () => {
      try { el.releasePointerCapture?.(e.pointerId); } catch { /* capture already lost (e.g. remounted across tracks) */ }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  // ── Edge trim ──
  const onTrimPointerDown = (edge: "left" | "right") => (e: React.PointerEvent) => {
    if (editingText) return;
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    selectClip(clip.id);
    pushHistory();

    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture?.(e.pointerId);
    const startX = e.clientX;
    const initial = {
      startSec: clip.startSec,
      durationSec: clip.durationSec,
      sourceInSec: clip.sourceInSec,
    };
    // Trimming the head moves the clip start, so keyframes (clip-relative)
    // shift with it to stay on the same frames of footage.
    const initialKeys = (clip as MediaClip).keyframes;
    const initialVolKeys = clip.kind === "text" ? undefined : (clip as MediaClip).volumeKeyframes;
    const initialSpeedKeys = clip.kind === "text" ? undefined : (clip as MediaClip).speedKeyframes;
    const headKeys = (dragged: number) => ({
      ...(initialKeys ? { keyframes: shiftKeyframes(initialKeys, dragged) } : {}),
      ...(initialVolKeys ? { volumeKeyframes: shiftKeyframes(initialVolKeys, dragged) } : {}),
      ...(initialSpeedKeys ? { speedKeyframes: shiftKeyframes(initialSpeedKeys, dragged) } : {}),
    });
    const sourceDur =
      sourceMedia?.durationSec != null ? sourceMedia.durationSec : Infinity;
    // Speed scales how a timeline-second of trim maps onto source-seconds.
    // (`clip` is the clip as it was when the drag began.)
    const sourceIn = (dragged: number) => Math.max(0, initial.sourceInSec + sourceOffsetAt(clip, dragged));
    const earliest = clipTimeAt(clip, -initial.sourceInSec);
    const latest = sourceDur === Infinity ? Infinity : clipTimeAt(clip, sourceDur - initial.sourceInSec);
    const anchors = collectAnchors();
    const overlapWin = clipNoOverlapWindow(
      clip.id,
      clip.trackId,
      initial.durationSec,
      initial.startSec,
      useEditor.getState().clips,
    );

    // Ripple trim (hold Alt as you grab the edge): the clip's position stays
    // put, and every later clip on this track moves with the edit — no gap is
    // left behind and nothing gets covered.
    const ripple = e.altKey;
    const initialEnd = initial.startSec + initial.durationSec;
    const followers = ripple
      ? Object.values(useEditor.getState().clips)
          .filter((c) => c.trackId === clip.trackId && c.id !== clip.id && c.startSec >= initialEnd - 1e-6)
          .map((c) => ({ id: c.id, startSec: c.startSec }))
      : [];
    const moveFollowers = (delta: number) => {
      if (followers.length === 0) return;
      updateClips(
        Object.fromEntries(followers.map((f) => [f.id, { startSec: Math.max(0, f.startSec + delta) }])),
      );
    };

    const onMove = (ev: PointerEvent) => {
      const dSec = (ev.clientX - startX) / pxPerSec;
      if (ripple && edge === "left") {
        // Trim the head off: the clip starts later in its source but keeps its
        // place; everything after slides left by the amount trimmed.
        const minDragged = earliest;
        const maxDragged = initial.durationSec - MIN_CLIP_DURATION;
        const dragged = Math.max(minDragged, Math.min(maxDragged, dSec));
        updateClip(clip.id, {
          startSec: initial.startSec,
          sourceInSec: sourceIn(dragged),
          durationSec: initial.durationSec - dragged,
          ...headKeys(dragged),
        });
        moveFollowers(-dragged);
        return;
      }
      if (ripple && edge === "right") {
        const sourceMaxDur = Math.max(MIN_CLIP_DURATION, latest);
        const nextDur = Math.max(MIN_CLIP_DURATION, Math.min(sourceMaxDur, initial.durationSec + dSec));
        updateClip(clip.id, { durationSec: nextDur });
        moveFollowers(nextDur - initial.durationSec);
        return;
      }
      if (edge === "left") {
        // Left edge: clamp by source start (sourceInSec >= 0), MIN_DUR, t>=0,
        // AND no-overlap window's lower bound. Source moves by dragged*speed, so
        // the source-floor limit is where the source would reach 0.
        const lowerByOverlap = overlapWin.min - initial.startSec;
        const minDragged = Math.max(
          earliest,
          -initial.startSec,
          lowerByOverlap,
        );
        const maxDragged = initial.durationSec - MIN_CLIP_DURATION;
        let dragged = Math.max(minDragged, Math.min(maxDragged, dSec));

        let nextStart = initial.startSec + dragged;
        if (!ev.shiftKey) {
          const snapped = snapToAnchors(nextStart, anchors, pxPerSec);
          dragged += snapped - nextStart;
          dragged = Math.max(minDragged, Math.min(maxDragged, dragged));
          nextStart = initial.startSec + dragged;
        }
        updateClip(clip.id, {
          startSec: nextStart,
          sourceInSec: sourceIn(dragged),
          durationSec: initial.durationSec - dragged,
          ...headKeys(dragged),
        });
      } else {
        // Right edge: extend duration up to source remaining AND up to the
        // next neighbour's start. Remaining source maps to timeline via /speed.
        const sourceMaxDur = Math.max(MIN_CLIP_DURATION, latest);
        const overlapMaxDur = overlapWin.max === Infinity
          ? Infinity
          : Math.max(MIN_CLIP_DURATION, overlapWin.max - initial.startSec + initial.durationSec);
        const maxDur = Math.min(sourceMaxDur, overlapMaxDur);
        let nextDur = Math.max(MIN_CLIP_DURATION, Math.min(maxDur, initial.durationSec + dSec));
        if (!ev.shiftKey) {
          const candidateEnd = initial.startSec + nextDur;
          const snapped = snapToAnchors(candidateEnd, anchors, pxPerSec);
          nextDur = Math.max(MIN_CLIP_DURATION, Math.min(maxDur, snapped - initial.startSec));
        }
        updateClip(clip.id, { durationSec: nextDur });
      }
    };
    const onUp = () => {
      try { el.releasePointerCapture?.(e.pointerId); } catch { /* capture already lost (e.g. remounted across tracks) */ }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  // ── Double-click to edit text clip ──
  const onDoubleClick = (e: React.MouseEvent) => {
    if (clip.kind !== "text") return;
    e.stopPropagation();
    selectClip(clip.id);
    setEditingText(true);
  };

  const commitText = (next: string) => {
    const trimmed = next.slice(0, TEXT_CHAR_LIMIT);
    pushHistory();
    updateClip(clip.id, { text: trimmed });
    setEditingText(false);
  };

  // ── Right-click context menu ──
  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Keep a multi-selection when right-clicking one of its clips, so the
    // menu's actions (push left/right) can act on the whole group.
    if (!useEditor.getState().selectedClipIds.includes(clip.id)) selectClip(clip.id);
    // Timeline-second under the cursor, so "Split" cuts exactly where you
    // right-clicked rather than at the (possibly far-away) playhead.
    const rect = e.currentTarget.getBoundingClientRect();
    const offsetSec = (e.clientX - rect.left) / pxPerSec;
    const atSec = clip.startSec + Math.max(0, Math.min(clip.durationSec, offsetSec));
    setCtxMenu({ x: e.clientX, y: e.clientY, atSec });
  };

  const left = clip.startSec * pxPerSec;
  const width = Math.max(2, clip.durationSec * pxPerSec);

  return (
    <div
      data-clip-id={clip.id}
      className={[
        "absolute top-1 bottom-1 rounded-md overflow-hidden flex select-none",
        isSelected ? "ring-2 ring-we-teal z-10" : missing ? "ring-1 ring-red-500" : "ring-1 ring-we-border",
        missing
          ? "bg-red-200"
          : clip.kind === "audio"
          ? "bg-emerald-100"
          : clip.kind === "text"
          ? "bg-amber-100"
          : "bg-we-hover",
      ].join(" ")}
      style={{ left, width }}
      draggable={false}
      onDragStart={(e) => e.preventDefault()}
      onPointerDown={onBodyPointerDown}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      title={
        missing && sourceMedia
          ? `Media offline — ${sourceMedia.name} was moved or deleted. Right-click → Replace file… to relink it.`
          : renderClipTitle(clip, sourceMedia)
      }
    >
      {editingPeers.length > 0 && (
        <div
          className="absolute inset-0 rounded-md pointer-events-none z-20"
          style={{ boxShadow: `inset 0 0 0 2px ${editingPeers[0].color}` }}
          title={`Selected by ${editingPeers.map((p) => p.name).join(", ")}`}
        >
          <span
            className="absolute top-0 right-0 px-1 text-[9px] leading-3 text-white rounded-bl"
            style={{ backgroundColor: editingPeers[0].color }}
          >
            {editingPeers.map((p) => p.name).join(", ")}
          </span>
        </div>
      )}
      <div
        onPointerDown={onTrimPointerDown("left")}
        className="w-1.5 shrink-0 bg-we-teal/60 hover:bg-we-teal cursor-ew-resize"
      />

      <div className="flex-1 min-w-0 relative cursor-grab active:cursor-grabbing">
        <ClipBackground clip={clip} sourceMedia={sourceMedia} width={width} missing={missing} />
        {editingText && clip.kind === "text" ? (
          <InlineTextEditor
            initialValue={(clip as TextClip).text}
            onCommit={commitText}
            onCancel={() => setEditingText(false)}
          />
        ) : (
          <ClipLabel clip={clip} sourceMedia={sourceMedia} />
        )}
      </div>

      <div
        onPointerDown={onTrimPointerDown("right")}
        className="w-1.5 shrink-0 bg-we-teal/60 hover:bg-we-teal cursor-ew-resize"
      />

      {ctxMenu && (
        <ContextMenu x={ctxMenu.x} y={ctxMenu.y} onClose={() => setCtxMenu(null)}>
          {clip.kind === "text" && (
            <ContextMenuItem icon={Pencil} onSelect={() => setEditingText(true)}>
              Edit text
            </ContextMenuItem>
          )}
          <ContextMenuItem
            icon={Scissors}
            onSelect={() => {
              // Split exactly where the user right-clicked. splitAtPlayhead
              // razors whatever sits under the playhead, so move it there first.
              setPlayhead(ctxMenu.atSec);
              splitAtPlayhead();
            }}
            shortcut="S"
          >
            Split here
          </ContextMenuItem>
          {missing && sourceMedia && (
            <ContextMenuItem
              icon={FolderSearch}
              onSelect={() => {
                void replaceMediaFile(sourceMedia)
                  .then((err) => {
                    if (err) window.alert(err);
                  })
                  .catch((e) => console.warn("Replace file failed", e));
              }}
            >
              Replace file…
            </ContextMenuItem>
          )}
          <PushItems clipId={clip.id} />
          {isTauri() && clip.kind === "text" && isCaptionTrack(clip.trackId) && (
            <ContextMenuItem
              icon={FileText}
              onSelect={() => void saveCaptionsSrt().catch((e) => console.warn("Caption export failed", e))}
            >
              Export captions for YouTube (.srt)…
            </ContextMenuItem>
          )}
          {clip.kind === "video" && (
            <ContextMenuItem icon={AudioLines} onSelect={() => detachAudio(clip.id)}>
              Detach audio
            </ContextMenuItem>
          )}
          {isTauri() && (clip.kind === "video" || clip.kind === "audio") && (
            <>
              <ContextMenuItem
                icon={VolumeX}
                onSelect={() => useTools.getState().openSilence(toolTargets(clip.id))}
              >
                Remove silence…
              </ContextMenuItem>
              <ContextMenuItem
                icon={Captions}
                onSelect={() => useTools.getState().openCaptions(toolTargets(clip.id))}
              >
                Generate captions…
              </ContextMenuItem>
              {clip.kind === "video" && (
                <ContextMenuItem icon={MessageSquareText} onSelect={() => useTwitchChatDialog.getState().open(clip.id)}>
                  Twitch chat replay & highlights…
                </ContextMenuItem>
              )}
            </>
          )}
          <ContextMenuItem icon={Trash2} danger onSelect={() => removeClip(clip.id)} shortcut="Del">
            Delete clip
          </ContextMenuItem>
        </ContextMenu>
      )}
    </div>
  );
}

/** The selection if this clip is part of it, else just this clip. */
function isCaptionTrack(trackId: string): boolean {
  const t = useEditor.getState().tracks.find((x) => x.id === trackId);
  return !!t && t.kind === "text" && /^captions\b/i.test(t.name);
}

function toolTargets(clipId: string): string[] {
  const sel = useEditor.getState().selectedClipIds;
  return sel.includes(clipId) ? sel : [clipId];
}

// "Push left / right" (#48): slide the clip — or the whole selection it's part
// of — as far as it goes, butting up against the nearest neighbour (or the
// timeline start). Same rules as a group drag: relative offsets are kept.
function PushItems({ clipId }: { clipId: string }) {
  const pushClips = useEditor((s) => s.pushClips);
  const selected = useEditor((s) => s.selectedClipIds);
  const clips = useEditor((s) => s.clips);
  const ids = selected.includes(clipId) ? selected : [clipId];
  const win = groupMoveWindow(ids, clips);
  const canLeft = win.min < -1e-6;
  const canRight = Number.isFinite(win.max) && win.max > 1e-6;
  const plural = ids.length > 1 ? "clips" : "clip";
  return (
    <>
      <ContextMenuItem icon={ArrowLeftToLine} disabled={!canLeft} onSelect={() => pushClips(ids, "left")}>
        Push {plural} left
      </ContextMenuItem>
      <ContextMenuItem icon={ArrowRightToLine} disabled={!canRight} onSelect={() => pushClips(ids, "right")}>
        Push {plural} right
      </ContextMenuItem>
    </>
  );
}

// ── Inline text editor ──

function InlineTextEditor({
  initialValue,
  onCommit,
  onCancel,
}: {
  initialValue: string;
  onCommit: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initialValue);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);

  const remaining = TEXT_CHAR_LIMIT - value.length;

  return (
    <div className="absolute inset-0 flex items-stretch">
      <textarea
        ref={ref}
        value={value}
        maxLength={TEXT_CHAR_LIMIT}
        onChange={(e) => setValue(e.target.value)}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onBlur={() => onCommit(value)}
        onKeyDown={(e) => {
          e.stopPropagation(); // don't let parent (timeline) catch Delete / S / Space
          if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          } else if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            onCommit(value);
          }
        }}
        className="flex-1 px-1.5 py-0.5 bg-amber-50/95 text-amber-900 text-xs outline-none resize-none border-2 border-amber-400 rounded-sm"
      />
      <span
        className={[
          "absolute bottom-0.5 right-1 text-[9px] font-mono tabular-nums pointer-events-none",
          remaining <= 20 ? "text-red-600" : "text-amber-700/70",
        ].join(" ")}
      >
        {remaining}
      </span>
    </div>
  );
}

function ClipBackground({
  clip,
  sourceMedia,
  width,
  missing,
}: {
  clip: Clip;
  sourceMedia: MediaItem | undefined;
  width: number;
  missing: boolean;
}) {
  if (clip.kind === "audio") {
    return <Waveform clip={clip as MediaClip} sourceMedia={sourceMedia} width={width} />;
  }
  if (clip.kind === "text") {
    return null;
  }
  if (clip.kind === "video" && sourceMedia?.src && !missing) {
    return <Filmstrip clip={clip} media={sourceMedia} />;
  }
  if (sourceMedia?.thumbnail) {
    return (
      <div
        className="absolute inset-0 bg-cover bg-center bg-no-repeat opacity-90"
        style={{ backgroundImage: `url(${sourceMedia.thumbnail})` }}
      />
    );
  }
  return null;
}

function ClipLabel({
  clip,
  sourceMedia,
}: {
  clip: Clip;
  sourceMedia: MediaItem | undefined;
}) {
  if (clip.kind === "text") {
    const t = clip as TextClip;
    return (
      <div className="absolute inset-0 flex items-center px-2 text-xs text-amber-900 truncate">
        {t.text || "Text"}
      </div>
    );
  }
  if (clip.kind === "audio") {
    return (
      <div className="absolute inset-0 flex items-center gap-1 px-2 text-xs text-emerald-900 truncate">
        <Music className="w-3 h-3" />
        <span className="truncate">{sourceMedia?.name ?? "Audio"}</span>
      </div>
    );
  }
  return (
    <div className="absolute left-1.5 right-1.5 top-0.5 px-1 py-0.5 rounded bg-black/55 text-white text-[10px] leading-3 truncate">
      {sourceMedia?.name ?? "Clip"}
    </div>
  );
}

// Pseudo-random bar heights shown while the real waveform is decoding (or if
// decoding fails) so the lane doesn't look empty.
function placeholderHeights(barCount: number): number[] {
  const heights: number[] = [];
  let seed = 1337;
  for (let i = 0; i < barCount; i++) {
    seed = (seed * 9301 + 49297) % 233280;
    heights.push(0.25 + (seed / 233280) * 0.7);
  }
  return heights;
}

function WaveformBars({ heights, dim }: { heights: number[]; dim?: boolean }) {
  return (
    <div className="absolute inset-0 flex items-end gap-px px-1 pb-1">
      {heights.map((h, i) => (
        <div
          key={i}
          className={`flex-1 rounded-sm ${dim ? "bg-emerald-500/30" : "bg-emerald-500/60"}`}
          style={{ height: `${Math.max(4, h * 100)}%` }}
        />
      ))}
    </div>
  );
}

/**
 * Real audio waveform for an audio clip: bar height tracks the source's peak
 * volume at that point in time (loud → tall, quiet → short), so the user can
 * spot speech/silence at a glance. Decoding happens off the main render path
 * (see useWaveform); until it resolves — or if the source can't be decoded —
 * a dimmed placeholder fills the space.
 */
function Waveform({
  clip,
  sourceMedia,
  width,
}: {
  clip: MediaClip;
  sourceMedia: MediaItem | undefined;
  width: number;
}) {
  const waveform = useWaveform(sourceMedia);
  const barCount = Math.max(8, Math.floor(width / 4));

  if (!waveform) {
    return <WaveformBars heights={placeholderHeights(barCount)} dim />;
  }

  const bucketAt = (bar: number) =>
    (clip.sourceInSec + sourceOffsetAt(clip, (bar / barCount) * clip.durationSec)) * waveform.bucketsPerSec;

  const heights: number[] = [];
  for (let i = 0; i < barCount; i++) {
    const from = Math.max(0, Math.floor(bucketAt(i)));
    const to = Math.min(
      waveform.peaks.length,
      Math.max(from + 1, Math.ceil(bucketAt(i + 1))),
    );
    let peak = 0;
    for (let b = from; b < to; b++) {
      if (waveform.peaks[b] > peak) peak = waveform.peaks[b];
    }
    heights.push(peak);
  }

  return <WaveformBars heights={heights} />;
}

// Whether a track lane (by kind) accepts a clip of the given kind during a
// cross-track drag. Mirrors isMediaCompatibleWithTrack but also handles text.
function laneAccepts(clipKind: Clip["kind"], trackKind: string): boolean {
  return trackAcceptsClipKind(trackKind as Track["kind"], clipKind);
}

function renderClipTitle(clip: Clip, m: MediaItem | undefined): string {
  const name = clip.kind === "text" ? "Text" : m?.name ?? "Clip";
  return `${name} · ${clip.durationSec.toFixed(2)}s`;
}
