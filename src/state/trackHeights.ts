import { create } from "zustand";

// How tall each timeline track is drawn (#66).
//
// This is how one person likes to look at the project, not part of the project:
// it stays out of the project file, undo history and collaboration, so someone
// on a small laptop can squash their tracks without shrinking everyone else's.

export const DEFAULT_TRACK_HEIGHT = 69;
/** Just enough for the track name and a one-line clip label. */
export const MIN_TRACK_HEIGHT = 28;
export const MAX_TRACK_HEIGHT = 240;
/** Below this there's no room for the volume slider under the name. */
export const COMPACT_TRACK_HEIGHT = 58;

const STORE_KEY = "weedit.trackHeights";
/** Oldest entries are dropped past this, so closed projects don't pile up forever. */
const MAX_SAVED = 500;

function load(): Record<string, number> {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || "{}") as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [id, h] of Object.entries(raw)) if (typeof h === "number" && Number.isFinite(h)) out[id] = clamp(h);
    return out;
  } catch {
    return {};
  }
}

const clamp = (h: number) => Math.round(Math.max(MIN_TRACK_HEIGHT, Math.min(MAX_TRACK_HEIGHT, h)));

interface TrackHeightsState {
  heights: Record<string, number>;
  /** Live update while dragging. Call `save` once on release. */
  setHeight: (trackIds: string[], px: number) => void;
  /** Back to the default height. Saves right away. */
  reset: (trackIds: string[]) => void;
  save: () => void;
}

export const useTrackHeights = create<TrackHeightsState>((set, get) => ({
  heights: load(),
  setHeight: (trackIds, px) =>
    set((s) => {
      const heights = { ...s.heights };
      for (const id of trackIds) {
        delete heights[id]; // re-insert at the end, so the cap drops the oldest
        heights[id] = clamp(px);
      }
      return { heights };
    }),
  reset: (trackIds) => {
    set((s) => {
      const heights = { ...s.heights };
      for (const id of trackIds) delete heights[id];
      return { heights };
    });
    get().save();
  },
  save: () => {
    try {
      const entries = Object.entries(get().heights).slice(-MAX_SAVED);
      localStorage.setItem(STORE_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch {
      /* storage full or unavailable: heights just won't outlive this session */
    }
  },
}));
