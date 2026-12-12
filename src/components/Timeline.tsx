import {
  ArrowDown,
  ArrowLeftToLine,
  ArrowUp,
  Bookmark,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  Image as ImageIcon,
  Magnet,
  ArrowRightToLine,
  Maximize2,
  MoreVertical,
  Music,
  Plus,
  Redo2,
  RotateCcw,
  Tag,
  Scissors,
  Search,
  Trash2,
  Type,
  Undo2,
  Video as VideoIcon,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ClipBlock } from "@/components/ClipBlock";
import { CollaboratorCursors } from "@/components/CollaboratorCursors";
import { Menu, MenuItem, MenuLabel, MenuSeparator } from "@/components/ui/Menu";
import { MAX_VOLUME } from "@/lib/audioGain";
import { ContextMenu, ContextMenuItem } from "@/components/ui/ContextMenu";
import { clipEdgeAnchors, gapAt, groupMoveWindow, isMediaCompatibleWithTrack, snapToAnchors } from "@/lib/clips";
import { autoLabelAudioTracks } from "@/lib/trackLabels";
import { markersToChapters } from "@/lib/shuttle";
import { formatTimecode, useEditor } from "@/state/editor";
import { usePrefs } from "@/state/prefs";
import { COMPACT_TRACK_HEIGHT, DEFAULT_TRACK_HEIGHT, MIN_TRACK_HEIGHT, useTrackHeights } from "@/state/trackHeights";
import type { Clip, Track, TrackKind } from "@/types";

// Stable empty list: a fresh [] in a selector re-renders forever (React #185).
const NO_MARKERS: import("../types").Marker[] = [];

// Bottom panel: editor toolbar + time ruler + track list. Phase 1.5 wires up
// clip rendering, drag/trim, drop, split, delete, undo/redo, and per-clip A/O.
export function Timeline() {
  const tracks = useEditor((s) => s.tracks);
  const playheadSec = useEditor((s) => s.playheadSec);
  const fps = useEditor((s) => s.project.fps);
  const pxPerSec = useEditor((s) => s.pxPerSec);
  const setZoom = useEditor((s) => s.setZoom);
  const addTrack = useEditor((s) => s.addTrack);
  const setPlayhead = useEditor((s) => s.setPlayhead);
  const clearSelection = useEditor((s) => s.clearSelection);
  const clipsMap = useEditor((s) => s.clips);
  const marquee = useMarqueeSelect();

  // Actual content end — the rightmost clip edge. Drives the displayed total.
  const contentEndSec = useMemo(() => {
    let max = 0;
    for (const c of Object.values(clipsMap)) {
      const end = c.startSec + c.durationSec;
      if (end > max) max = end;
    }
    return max;
  }, [clipsMap]);

  // Visible scroll/ruler duration: at least 60s, else 1.2× the content end so
  // the rightmost clip handle isn't jammed against the edge. (Padding is for
  // layout only — never shown as the project length.)
  const totalSec = useMemo(() => Math.max(contentEndSec * 1.2, 60), [contentEndSec]);

  const totalDisplay = formatTimecode(playheadSec, fps);
  const totalLength = formatTimecode(contentEndSec, fps);

  const rulerRef = useRef<HTMLDivElement>(null);

  // Scrubbing the ruler snaps the playhead to clip edges while snapping is on,
  // so a cut made earlier on one track can be matched exactly on another later
  // — without it you can never land back on an existing cut by hand (#37).
  const onRulerMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const lane = rulerRef.current;
    if (!lane) return;
    const rect = lane.getBoundingClientRect();
    const anchors = [...clipEdgeAnchors(Object.values(clipsMap)), 0];
    const setFromX = (clientX: number, shiftKey: boolean) => {
      const x = Math.max(0, clientX - rect.left + lane.scrollLeft);
      const sec = x / pxPerSec;
      // Shift is the universal "ignore snapping" modifier here, matching the
      // clip drag/trim handlers.
      const snap = usePrefs.getState().snapPlayhead && !shiftKey;
      setPlayhead(snap ? snapToAnchors(sec, anchors, pxPerSec) : sec);
    };
    setFromX(e.clientX, e.shiftKey);
    const onMove = (ev: MouseEvent) => setFromX(ev.clientX, ev.shiftKey);
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  };

  // Total scroll width = track-header column + content width at current zoom +
  // a little headroom so the rightmost clip handle doesn't sit against the edge.
  const TRACK_HEADER_PX = 160;
  const SCROLL_INNER_WIDTH = TRACK_HEADER_PX + totalSec * pxPerSec + 24;

  // "Fit" computes a zoom level that makes the timeline content fit in the
  // visible scroll-container width. Useful after importing a long VOD where
  // the default px/sec is way too granular.
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const fitToWindow = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const available = el.clientWidth - TRACK_HEADER_PX - 24;
    if (available <= 0 || totalSec <= 0) return;
    setZoom(available / totalSec);
  }, [totalSec, setZoom]);

  // Auto-fit on first import if the existing zoom would leave content
  // running far off-screen. Only fires once per project load.
  const hasAutoFit = useRef(false);
  useEffect(() => {
    if (hasAutoFit.current) return;
    if (totalSec <= 60) return; // default 60s window is fine
    const el = scrollContainerRef.current;
    if (!el || el.clientWidth <= 0) return;
    const wouldOverflowBy = (totalSec * pxPerSec) / (el.clientWidth - TRACK_HEADER_PX - 24);
    if (wouldOverflowBy > 2.5) {
      fitToWindow();
      hasAutoFit.current = true;
    }
  }, [totalSec, pxPerSec, fitToWindow]);

  // Zoom to `nextPx` keeping one point of the timeline fixed on screen. With
  // the "zoom to playhead" pref on, that point is the playhead (pulled into
  // view if it's off-screen); otherwise it's `viewportX` (the mouse pointer
  // for Alt+wheel) or, failing that, the middle of the visible lanes.
  const zoomAnchored = useCallback((nextPx: number, viewportX?: number) => {
    const el = scrollContainerRef.current;
    const { pxPerSec: cur, playheadSec: ph, setZoom: zoom } = useEditor.getState();
    if (!el || cur <= 0) {
      zoom(nextPx);
      return;
    }
    let anchorX: number;
    let anchorSec: number;
    if (usePrefs.getState().zoomToPlayhead) {
      anchorSec = ph;
      const shownAt = TRACK_HEADER_PX + ph * cur - el.scrollLeft;
      anchorX = Math.max(TRACK_HEADER_PX, Math.min(el.clientWidth, shownAt));
    } else {
      anchorX = viewportX ?? TRACK_HEADER_PX + (el.clientWidth - TRACK_HEADER_PX) / 2;
      anchorSec = Math.max(0, (anchorX + el.scrollLeft - TRACK_HEADER_PX) / cur);
    }
    zoom(nextPx);
    const next = useEditor.getState().pxPerSec;
    // Re-anchor after the DOM reflows to the new width.
    requestAnimationFrame(() => {
      el.scrollLeft = TRACK_HEADER_PX + anchorSec * next - anchorX;
    });
  }, []);

  // Alt+wheel zooms the timeline; middle-mouse-drag pans it. Bound natively so
  // the wheel listener can be non-passive (preventDefault) and so we can stop
  // the browser's middle-click autoscroll.
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      if (!e.altKey) return;
      e.preventDefault();
      const cur = useEditor.getState().pxPerSec;
      // Keep the time under the cursor (or the playhead) fixed across the zoom
      // so the content doesn't jump (which reads as a flash).
      const rect = el.getBoundingClientRect();
      zoomAnchored(cur * (e.deltaY < 0 ? 1.12 : 1 / 1.12), e.clientX - rect.left);
    };

    let panning = false;
    let lastX = 0;
    let lastY = 0;
    const onDown = (e: MouseEvent) => {
      if (e.button !== 1) return; // middle button
      e.preventDefault();
      panning = true;
      lastX = e.clientX;
      lastY = e.clientY;
      el.style.cursor = "grabbing";
    };
    const onMove = (e: MouseEvent) => {
      if (!panning) return;
      el.scrollLeft -= e.clientX - lastX;
      el.scrollTop -= e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
    };
    const onUp = () => {
      if (!panning) return;
      panning = false;
      el.style.cursor = "";
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("mousedown", onDown);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("mousedown", onDown);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [zoomAnchored]);

  return (
    <section className="flex-1 w-full flex flex-col min-h-0 h-full bg-we-panel border-t border-we-border min-w-0 select-none">
      <TimelineToolbar
        timecode={`${totalDisplay} / ${totalLength}`}
        pxPerSec={pxPerSec}
        onZoom={zoomAnchored}
        onAddTrack={addTrack}
        onFit={fitToWindow}
      />
      {/* The single scroller for the timeline. Track headers stick to the left
          via `position: sticky`; the ruler row sticks to the top so it stays
          visible while scrolling tracks vertically. overflow-auto keeps zoomed
          lanes / extra tracks contained instead of pushing the whole app. */}
      <div
        ref={scrollContainerRef}
        className="flex-1 min-h-0 overflow-auto"
        style={{ scrollbarGutter: "stable" }}
      >
        {/* minWidth 100% so when the content is narrower than the panel (zoomed
            out) the lanes still fill the full width instead of leaving an empty
            gap on the right. */}
        <div className="relative" style={{ width: SCROLL_INNER_WIDTH, minWidth: "100%" }}>
          {/* Ruler row */}
          <div className="flex sticky top-0 z-30">
            <div className="w-40 shrink-0 sticky left-0 z-30 border-r border-b border-we-border bg-we-trackHead h-7" />
            <div ref={rulerRef} onMouseDown={onRulerMouseDown} className="flex-1 cursor-ew-resize">
              <Ruler totalSec={totalSec} pxPerSec={pxPerSec} playheadSec={playheadSec} />
            </div>
          </div>
          {/* Track rows */}
          <div
            onMouseDown={marquee.onMouseDown}
            onClickCapture={marquee.onClickCapture}
            onClick={(e) => { if (e.target === e.currentTarget) clearSelection(); }}
          >
            {tracks.map((t) => (
              <TrackRow key={t.id} track={t} totalSec={totalSec} pxPerSec={pxPerSec} />
            ))}
            <PlayheadOverlay playheadSec={playheadSec} pxPerSec={pxPerSec} />
            <CollaboratorCursors pxPerSec={pxPerSec} />
            <TimelineDropHint visible={tracks.every((t) => t.clipIds.length === 0)} />
          </div>
        </div>
      </div>
      {marquee.box && (
        <div
          className="fixed z-50 pointer-events-none border border-we-teal bg-we-teal/15 rounded-sm"
          style={{
            left: Math.min(marquee.box.x0, marquee.box.x1),
            top: Math.min(marquee.box.y0, marquee.box.y1),
            width: Math.abs(marquee.box.x1 - marquee.box.x0),
            height: Math.abs(marquee.box.y1 - marquee.box.y0),
          }}
        />
      )}
    </section>
  );
}

interface MarqueeBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Pixels the pointer must travel before a press on empty lane space becomes a box. */
const MARQUEE_THRESHOLD_PX = 4;

/**
 * Box selection (#57): press on empty lane space and drag to draw a rectangle;
 * every clip it touches is selected on release. Shift / Ctrl / Cmd adds to the
 * current selection instead of replacing it. A press that doesn't move is still
 * an ordinary click (which clears the selection).
 *
 * Hit-testing uses the clips' on-screen rects, so it stays right however the
 * timeline is zoomed or scrolled — including scrolling mid-drag.
 */
function useMarqueeSelect() {
  const [box, setBox] = useState<MarqueeBox | null>(null);
  const suppressClick = useRef(false);

  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    // Only empty space: the rows container itself or a bare lane.
    const onEmptyLane = target === e.currentTarget || (target.dataset.trackId != null && target === e.target);
    if (!onEmptyLane || target.closest("[data-clip-id]")) return;

    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    const start = { x: e.clientX, y: e.clientY };
    let current: MarqueeBox | null = null;

    const onMove = (ev: MouseEvent) => {
      if (!current) {
        if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < MARQUEE_THRESHOLD_PX) return;
        current = { x0: start.x, y0: start.y, x1: ev.clientX, y1: ev.clientY };
      }
      current = { ...current, x1: ev.clientX, y1: ev.clientY };
      setBox(current);
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      if (!current) return; // a plain click — let onClick handle it
      suppressClick.current = true; // the click that follows this mouseup isn't a "clear"
      const left = Math.min(current.x0, current.x1);
      const right = Math.max(current.x0, current.x1);
      const top = Math.min(current.y0, current.y1);
      const bottom = Math.max(current.y0, current.y1);
      const hits: string[] = [];
      document.querySelectorAll<HTMLElement>("[data-clip-id]").forEach((el) => {
        const r = el.getBoundingClientRect();
        // "Inside or touching" the box.
        if (r.right >= left && r.left <= right && r.bottom >= top && r.top <= bottom) {
          hits.push(el.dataset.clipId!);
        }
      });
      useEditor.getState().selectClips(hits, additive);
      setBox(null);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  };

  const onClickCapture = (e: React.MouseEvent) => {
    if (!suppressClick.current) return;
    suppressClick.current = false;
    e.stopPropagation();
  };

  return { box, onMouseDown, onClickCapture };
}

const ZOOM_SLIDER_MIN = 0.1;
const ZOOM_SLIDER_MAX = 50;

function TimelineToolbar({
  timecode,
  pxPerSec,
  onZoom,
  onAddTrack,
  onFit,
}: {
  timecode: string;
  pxPerSec: number;
  onZoom: (n: number) => void;
  onAddTrack: (kind: TrackKind) => void;
  onFit: () => void;
}) {
  const undo = useEditor((s) => s.undo);
  const redo = useEditor((s) => s.redo);
  const past = useEditor((s) => s.past);
  const future = useEditor((s) => s.future);
  const splitAtPlayhead = useEditor((s) => s.splitAtPlayhead);
  const deleteSelected = useEditor((s) => s.deleteSelected);
  const selectedCount = useEditor((s) => s.selectedClipIds.length);
  const snapPlayhead = usePrefs((s) => s.snapPlayhead);
  const setSnapPlayhead = usePrefs((s) => s.setSnapPlayhead);
  const audioTrackCount = useEditor((s) => s.tracks.filter((t) => t.kind === "audio").length);

  return (
    <div className="h-11 shrink-0 flex items-center gap-1 px-3 border-b border-we-border whitespace-nowrap">
      <Menu
        trigger={({ onClick }) => (
          <button
            onClick={onClick}
            className="inline-flex items-center gap-1.5 px-2 py-1 rounded text-sm text-we-ink hover:bg-we-hover"
          >
            <Plus className="w-4 h-4 text-we-teal" />
            Track
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
        )}
      >
        <MenuLabel>Add track</MenuLabel>
        <MenuItem icon={VideoIcon} onSelect={() => onAddTrack("video")}>Video track</MenuItem>
        <MenuItem icon={ImageIcon} onSelect={() => onAddTrack("image")}>Image track</MenuItem>
        <MenuItem icon={Music}     onSelect={() => onAddTrack("audio")}>Audio track</MenuItem>
        <MenuItem icon={Type}      onSelect={() => onAddTrack("text")}>Text track</MenuItem>
        <MenuSeparator />
        <MenuItem
          icon={Tag}
          disabled={audioTrackCount === 0}
          onSelect={() => void autoLabelAudioTracks()}
        >
          Auto-label audio tracks
        </MenuItem>
        <MenuSeparator />
        <MenuLabel>Track heights</MenuLabel>
        <MenuItem icon={ChevronsDownUp} onSelect={() => resizeAllTracks(MIN_TRACK_HEIGHT)}>
          Make all tracks small
        </MenuItem>
        <MenuItem icon={ChevronsUpDown} onSelect={() => resizeAllTracks(null)}>
          Reset all track heights
        </MenuItem>
      </Menu>

      <Sep />

      <ToolbarButton
        icon={Undo2}
        label="Undo"
        collapsible
        shortcut="Ctrl+Z"
        disabled={past.length === 0}
        onClick={undo}
      />
      <ToolbarButton
        icon={Redo2}
        label="Redo"
        collapsible
        shortcut="Ctrl+Y"
        disabled={future.length === 0}
        onClick={redo}
      />

      <Sep />

      <ToolbarButton
        icon={Scissors}
        accent
        label="Split"
        shortcut="S"
        onClick={splitAtPlayhead}
      />

      <Sep />

      <ToolbarButton
        icon={Trash2}
        label="Delete"
        collapsible
        shortcut="Del"
        disabled={selectedCount === 0}
        onClick={deleteSelected}
      />

      <Sep />

      <MarkerMenu />

      <Sep />

      <ToolbarButton
        icon={Magnet}
        label="Snap"
        shortcut="N"
        active={snapPlayhead}
        onClick={() => setSnapPlayhead(!snapPlayhead)}
        title={
          snapPlayhead
            ? "Snapping on — the playhead and clips snap to clip edges (hold Shift to override)"
            : "Snapping off — the playhead and clips move freely"
        }
      />

      <PushButtons />

      <div className="flex-1" />

      <span className="font-mono text-sm text-we-ink tabular-nums">{timecode}</span>

      <div className="min-w-0 flex items-center gap-2 ml-3">
        <button onClick={onFit} className="we-btn-ghost" title="Fit timeline to window">
          <Maximize2 className="w-4 h-4 text-we-muted" />
          Fit
        </button>
        <Search className="w-4 h-4 text-we-muted" />
        {/* Logarithmic so each notch zooms by the same ratio — a linear 0.1–50
            range crams all the zoomed-out levels into the first few pixels. */}
        <input
          type="range"
          min={Math.log(ZOOM_SLIDER_MIN)}
          max={Math.log(ZOOM_SLIDER_MAX)}
          step={0.01}
          value={Math.log(Math.max(ZOOM_SLIDER_MIN, Math.min(ZOOM_SLIDER_MAX, pxPerSec)))}
          onChange={(e) => onZoom(Math.exp(parseFloat(e.target.value)))}
          className="accent-we-teal w-32 min-w-12 shrink"
          aria-label="Timeline zoom"
        />
        <Search className="w-4 h-4 text-we-muted" />
      </div>
    </div>
  );
}

function MarkerMenu() {
  const markers = useEditor((s) => s.project.markers ?? NO_MARKERS);
  const [copied, setCopied] = useState(false);
  const add = () => {
    const ed = useEditor.getState();
    ed.addMarker(ed.playheadSec);
  };
  const copyChapters = async () => {
    try {
      await navigator.clipboard.writeText(markersToChapters(markers));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      console.error("Clipboard write failed:", err);
    }
  };
  return (
    <Menu
      trigger={({ onClick }) => (
        <button onClick={onClick} className="we-btn-ghost" title="Markers & chapters (M adds one at the playhead)">
          <Bookmark className="w-4 h-4 text-we-muted" />
          Markers{markers.length > 0 ? ` (${markers.length})` : ""}
          <ChevronDown className="w-3.5 h-3.5" />
        </button>
      )}
    >
      <MenuLabel>Markers</MenuLabel>
      <MenuItem icon={Bookmark} onSelect={add} shortcut="M">
        Add marker at playhead
      </MenuItem>
      <MenuItem disabled={markers.length === 0} onSelect={() => void copyChapters()}>
        {copied ? "Copied!" : "Copy as YouTube chapters"}
      </MenuItem>
      <MenuItem
        disabled={markers.length === 0}
        onSelect={() => {
          if (window.confirm(`Delete all ${markers.length} markers?`)) useEditor.getState().clearMarkers();
        }}
      >
        Clear all markers
      </MenuItem>
      {markers.length > 0 && (
        <>
          <MenuSeparator />
          <MenuLabel>Jump to</MenuLabel>
          {markers.slice(0, 20).map((m) => (
            <MenuItem key={m.id} onSelect={() => useEditor.getState().setPlayhead(m.sec)}>
              <span className="font-mono text-[11px] text-we-muted mr-2">{formatTimecode(m.sec, 30).slice(0, 8)}</span>
              {m.label}
            </MenuItem>
          ))}
        </>
      )}
    </Menu>
  );
}

// Push left / right for the selection (#61) — the same action as the clip
// context menu, one click away for fast skim-and-cut editing.
function PushButtons() {
  const pushClips = useEditor((s) => s.pushClips);
  const selected = useEditor((s) => s.selectedClipIds);
  const clips = useEditor((s) => s.clips);
  const win = useMemo(
    () => (selected.length ? groupMoveWindow(selected, clips) : { min: 0, max: 0 }),
    [selected, clips],
  );
  const canLeft = selected.length > 0 && win.min < -1e-6;
  const canRight = selected.length > 0 && Number.isFinite(win.max) && win.max > 1e-6;
  return (
    <>
      <ToolbarButton
        icon={ArrowLeftToLine}
        label="Push left"
        collapsible
        disabled={!canLeft}
        onClick={() => pushClips(selected, "left")}
        title="Slide the selected clips left until they touch the clip before them"
      />
      <ToolbarButton
        icon={ArrowRightToLine}
        label="Push right"
        collapsible
        disabled={!canRight}
        onClick={() => pushClips(selected, "right")}
        title="Slide the selected clips right until they touch the clip after them"
      />
    </>
  );
}

function ToolbarButton({
  icon: Icon,
  label,
  shortcut,
  onClick,
  disabled,
  accent,
  active,
  title,
  collapsible,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  shortcut?: string;
  onClick?: () => void;
  disabled?: boolean;
  accent?: boolean;
  /** Renders as a pressed toggle (for on/off tools like snapping). */
  active?: boolean;
  /** Overrides the default "Label (Shortcut)" tooltip. */
  title?: string;
  /** Drop to just the icon on laptop-width windows, where the full row doesn't fit (#68). */
  collapsible?: boolean;
}) {
  const tip = title ?? (shortcut ? `${label} (${shortcut})` : label);
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={shortcut && title ? `${tip} (${shortcut})` : tip}
      aria-pressed={active}
      aria-label={label}
      className={[
        "we-btn-ghost",
        disabled ? "opacity-40 cursor-not-allowed" : "",
        active ? "bg-we-teal/15 text-we-ink" : "",
      ].join(" ")}
    >
      <Icon
        className={[
          "w-4 h-4",
          (accent || active) && !disabled ? "text-we-teal" : "text-we-muted",
        ].join(" ")}
      />
      <span className={collapsible ? "max-[1400px]:hidden" : undefined}>{label}</span>
    </button>
  );
}

function Sep() {
  return <div className="w-px h-5 bg-we-border mx-1" />;
}

function Ruler({
  totalSec,
  pxPerSec,
  playheadSec,
}: {
  totalSec: number;
  pxPerSec: number;
  playheadSec: number;
}) {
  const niceIntervals = [1, 2, 5, 10, 30, 60, 300, 600, 1800, 3600];
  const targetPxPerTick = 120;
  const desiredSec = targetPxPerTick / pxPerSec;
  const major = niceIntervals.find((s) => s >= desiredSec) ?? 3600;
  const ticks: number[] = [];
  for (let s = 0; s <= totalSec; s += major) ticks.push(s);

  return (
    <div className="relative h-7 overflow-hidden bg-we-panel border-b border-we-border">
      <div className="relative h-full" style={{ width: totalSec * pxPerSec }}>
        <RulerMarkers pxPerSec={pxPerSec} />
        {ticks.map((s) => (
          <div
            key={s}
            className="absolute top-0 h-full text-[11px] text-we-muted border-l border-we-border pl-1 pt-0.5 tabular-nums"
            style={{ left: s * pxPerSec }}
          >
            {labelForSec(s)}
          </div>
        ))}
        <div
          className="absolute top-0 bottom-0 w-px bg-we-teal"
          style={{ left: playheadSec * pxPerSec }}
        />
      </div>
    </div>
  );
}

function labelForSec(s: number): string {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const pad = (n: number) => n.toString().padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

function TrackRow({
  track,
  totalSec,
  pxPerSec,
}: {
  track: Track;
  totalSec: number;
  pxPerSec: number;
}) {
  const dragSession = useEditor((s) => s.dragSession);
  const hoverTrackId = useEditor((s) => s.hoverTrackId);
  const clipsMap = useEditor((s) => s.clips);
  const clearSelection = useEditor((s) => s.clearSelection);
  const closeGap = useEditor((s) => s.closeGap);
  const height = useTrackHeights((s) => s.heights[track.id] ?? DEFAULT_TRACK_HEIGHT);
  const [gapMenu, setGapMenu] = useState<{ x: number; y: number; atSec: number } | null>(null);

  const clips: Clip[] = useMemo(
    () =>
      track.clipIds
        .map((id) => clipsMap[id])
        .filter((c): c is Clip => Boolean(c)),
    [track.clipIds, clipsMap],
  );

  // Visual compatibility comes from the active drag session; "hovering" is set
  // by the custom drag controller via setHoverTrackId. Native HTML5 drop is no
  // longer used — see src/lib/customDrag.ts.
  const visualCompatibility: "compatible" | "incompatible" | "idle" = dragSession
    ? isMediaCompatibleWithTrack(dragSession.kind, track)
      ? "compatible"
      : "incompatible"
    : "idle";
  const isHovered = hoverTrackId === track.id;

  return (
    <div className="flex border-b border-we-border" style={{ height }}>
      <div className="sticky left-0 z-20 bg-we-trackHead flex">
        <TrackHeader track={track} compact={height < COMPACT_TRACK_HEIGHT} />
        <TrackResizeHandle trackId={track.id} height={height} />
      </div>
      <div
        className={[
          "relative flex-1 transition-colors",
          visualCompatibility === "compatible" && isHovered ? "bg-we-teal/15 ring-1 ring-inset ring-we-teal/60" : "bg-we-rail/40",
          visualCompatibility === "incompatible" && isHovered ? "bg-red-100/40" : "",
        ].join(" ")}
        style={{ minWidth: totalSec * pxPerSec }}
        data-track-id={track.id}
        data-track-kind={track.kind}
        onClick={(e) => {
          if (e.target === e.currentTarget) clearSelection();
        }}
        onContextMenu={(e) => {
          // Right-click on empty lane space: offer to close the gap (#48).
          if (e.target !== e.currentTarget) return;
          e.preventDefault();
          const rect = e.currentTarget.getBoundingClientRect();
          setGapMenu({ x: e.clientX, y: e.clientY, atSec: Math.max(0, (e.clientX - rect.left) / pxPerSec) });
        }}
      >
        {clips.map((c) => (
          <ClipBlock key={c.id} clip={c} pxPerSec={pxPerSec} />
        ))}
        {gapMenu && (
          <ContextMenu x={gapMenu.x} y={gapMenu.y} onClose={() => setGapMenu(null)}>
            <ContextMenuItem
              icon={ArrowLeftToLine}
              disabled={!gapAt(track.id, gapMenu.atSec, clipsMap)}
              onSelect={() => closeGap(track.id, gapMenu.atSec)}
            >
              Close gap (ripple delete)
            </ContextMenuItem>
          </ContextMenu>
        )}
      </div>
    </div>
  );
}

/** Set every track to one height, or back to the default with `null`. */
function resizeAllTracks(px: number | null): void {
  const ids = useEditor.getState().tracks.map((t) => t.id);
  const store = useTrackHeights.getState();
  if (px == null) {
    store.reset(ids);
    return;
  }
  store.setHeight(ids, px);
  store.save();
}

/**
 * Grab strip along the bottom edge of a track's header: drag to make that track
 * taller or shorter, Shift-drag to size them all together, double-click to
 * reset (#66).
 */
function TrackResizeHandle({ trackId, height }: { trackId: string; height: number }) {
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation(); // not the start of a box selection
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const startY = e.clientY;
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      const delta = ev.clientY - startY;
      if (!moved && Math.abs(delta) < 2) return; // a click or double-click
      moved = true;
      const ids = ev.shiftKey ? useEditor.getState().tracks.map((t) => t.id) : [trackId];
      useTrackHeights.getState().setHeight(ids, height + delta);
    };
    const onEnd = () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onEnd);
      el.removeEventListener("pointercancel", onEnd);
      if (moved) useTrackHeights.getState().save();
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onEnd);
    el.addEventListener("pointercancel", onEnd);
  };
  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label="Track height"
      onPointerDown={onPointerDown}
      onDoubleClick={() => useTrackHeights.getState().reset([trackId])}
      className="absolute inset-x-0 bottom-0 h-1.5 cursor-row-resize touch-none hover:bg-we-teal/50 active:bg-we-teal/50 transition-colors"
      title="Drag to change this track's height. Shift-drag changes every track, double-click resets."
    />
  );
}

function TrackHeader({ track, compact }: { track: Track; compact: boolean }) {
  const setVolume = useEditor((s) => s.setTrackVolume);
  const setMuted = useEditor((s) => s.setTrackMuted);
  const renameTrack = useEditor((s) => s.renameTrack);
  const removeTrack = useEditor((s) => s.removeTrack);
  const moveTrack = useEditor((s) => s.moveTrack);
  const isFirst = useEditor((s) => s.tracks[0]?.id === track.id);
  const isLast = useEditor((s) => s.tracks[s.tracks.length - 1]?.id === track.id);

  const onRename = () => {
    const next = window.prompt(`Rename ${track.name}`, track.name);
    if (next != null) {
      const trimmed = next.trim();
      if (trimmed) renameTrack(track.id, trimmed);
    }
  };

  const onDelete = () => {
    if (window.confirm(`Delete ${track.name}? This will also remove its clips.`)) {
      removeTrack(track.id);
    }
  };

  // Image tracks hold stills only — nothing to hear, so no volume controls.
  const audible = track.kind !== "text" && track.kind !== "image";
  const muteButton = (
    <button
      onClick={() => setMuted(track.id, !track.muted)}
      className="we-btn-ghost p-0.5"
      title={track.muted ? "Unmute" : "Mute"}
    >
      {track.muted ? <VolumeX className="w-4 h-4 text-we-muted" /> : <Volume2 className="w-4 h-4 text-we-muted" />}
    </button>
  );
  return (
    <div
      className={[
        "w-40 shrink-0 px-3 border-r border-we-border bg-we-trackHead flex flex-col",
        compact ? "justify-center" : "justify-between gap-1.5 py-2",
      ].join(" ")}
    >
      <div className="flex items-center gap-1">
        <span
          className={["flex-1 min-w-0 font-medium text-we-ink truncate", compact ? "text-xs" : "text-sm"].join(" ")}
          title={track.name}
        >
          {track.name}
        </span>
        {compact && audible && muteButton}
        <Menu
          align="right"
          trigger={({ onClick }) => (
            <button
              onClick={onClick}
              className={["we-btn-ghost", compact ? "p-0.5" : "p-1"].join(" ")}
              aria-label={`${track.name} options`}
            >
              <MoreVertical className="w-4 h-4" />
            </button>
          )}
        >
          <MenuItem onSelect={onRename}>Rename…</MenuItem>
          {track.kind === "audio" && (
            <MenuItem icon={Tag} onSelect={() => void autoLabelAudioTracks(track.id)}>
              Auto-label from audio
            </MenuItem>
          )}
          <MenuItem onSelect={() => setMuted(track.id, !track.muted)}>
            {track.muted ? "Unmute" : "Mute"}
          </MenuItem>
          {audible && (
            <MenuItem
              icon={RotateCcw}
              disabled={track.volume === 1}
              onSelect={() => setVolume(track.id, 1)}
            >
              Reset volume
            </MenuItem>
          )}
          <MenuSeparator />
          <MenuItem icon={ArrowUp} disabled={isFirst} onSelect={() => moveTrack(track.id, "up")}>
            Move up
          </MenuItem>
          <MenuItem icon={ArrowDown} disabled={isLast} onSelect={() => moveTrack(track.id, "down")}>
            Move down
          </MenuItem>
          <MenuSeparator />
          <MenuItem danger icon={Trash2} onSelect={onDelete}>Delete track</MenuItem>
        </Menu>
      </div>
      {audible && !compact && (
        <div className="flex items-center gap-2">
          {muteButton}
          <input
            type="range"
            min={0}
            max={MAX_VOLUME}
            step={0.01}
            value={track.volume}
            onChange={(e) => setVolume(track.id, parseFloat(e.target.value))}
            className="accent-we-teal flex-1 min-w-0"
            title={`${Math.round(track.volume * 100)}%`}
            aria-label={`${track.name} volume`}
          />
        </div>
      )}
    </div>
  );
}

function PlayheadOverlay({
  playheadSec,
  pxPerSec,
}: {
  playheadSec: number;
  pxPerSec: number;
}) {
  return (
    <div
      className="absolute top-0 bottom-0 w-px bg-we-teal pointer-events-none"
      style={{ left: 160 + playheadSec * pxPerSec }}
    />
  );
}

function TimelineDropHint({ visible }: { visible: boolean }) {
  if (!visible) return null;
  return (
    <div className="absolute inset-0 grid place-items-center pointer-events-none">
      <div className="flex flex-col items-center gap-2 text-we-muted">
        <DropAffordanceArt />
        <p className="text-sm">Drag and drop media from the library above</p>
      </div>
    </div>
  );
}

function DropAffordanceArt() {
  return (
    <svg width="170" height="80" viewBox="0 0 170 80" fill="none" aria-hidden>
      <rect x="6" y="6" width="68" height="52" rx="6" fill="#e2e8f0" />
      <path d="M14 50l16-18 10 12 8-8 18 14H14z" fill="#94a3b8" />
      <circle cx="32" cy="22" r="5" fill="#cbd5e1" />
      <path
        d="M82 30c10 14 22 18 36 8"
        stroke="#94a3b8"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeDasharray="3 3"
      />
      <path d="M114 32l8 8-9 5" stroke="#94a3b8" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" fill="none" />
      <rect x="100" y="34" width="62" height="42" rx="6" stroke="#cbd5e1" strokeDasharray="4 4" />
      <path d="M124 56l8-9 6 7 4-4 8 8h-26z" fill="#cbd5e1" />
    </svg>
  );
}

/**
 * Markers drawn on the ruler. Click jumps to one, double-click renames it,
 * right-click deletes it. They're part of the project, so collaborators see
 * the same ones.
 */
function RulerMarkers({ pxPerSec }: { pxPerSec: number }) {
  const markers = useEditor((s) => s.project.markers ?? NO_MARKERS);
  return (
    <>
      {markers.map((m) => (
        <button
          key={m.id}
          className="absolute top-0 z-10 h-full flex items-start group"
          style={{ left: m.sec * pxPerSec - 1 }}
          title={`${m.label} — click to jump, double-click to rename, right-click to delete`}
          onMouseDown={(e) => {
            e.stopPropagation(); // don't start a ruler scrub
            if (e.button === 0) useEditor.getState().setPlayhead(m.sec);
          }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            const next = window.prompt("Marker name", m.label);
            if (next != null && next.trim()) useEditor.getState().renameMarker(m.id, next.trim());
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (window.confirm(`Delete marker "${m.label}"?`)) useEditor.getState().removeMarker(m.id);
          }}
        >
          <span className="w-0.5 h-full" style={{ backgroundColor: m.color ?? "#f59e0b" }} />
          <span
            className="ml-0.5 mt-0.5 px-1 rounded-sm text-[9px] leading-3 text-white max-w-[120px] truncate opacity-90 group-hover:opacity-100"
            style={{ backgroundColor: m.color ?? "#f59e0b" }}
          >
            {m.label}
          </span>
        </button>
      ))}
    </>
  );
}
