import { LayoutGrid } from "lucide-react";
import { usePrefs } from "@/state/prefs";

// Card grid for the media bin and library tabs, with a user-chosen number of
// columns (#60) instead of the old fixed 2/3/4 breakpoints.

export const MIN_LIBRARY_COLUMNS = 2;
export const MAX_LIBRARY_COLUMNS = 8;

export function LibraryGrid({ children }: { children: React.ReactNode }) {
  const cols = usePrefs((s) => s.libraryColumns);
  const n = Math.max(MIN_LIBRARY_COLUMNS, Math.min(MAX_LIBRARY_COLUMNS, Math.round(cols)));
  return (
    <div
      className={n >= 6 ? "grid gap-2" : "grid gap-3"}
      style={{ gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` }}
    >
      {children}
    </div>
  );
}

/** Compact "cards per row" slider for a panel header. */
export function ColumnsSlider() {
  const cols = usePrefs((s) => s.libraryColumns);
  const setPref = usePrefs((s) => s.setPref);
  return (
    <label className="inline-flex items-center gap-1.5 text-we-muted" title={`${cols} per row`}>
      <LayoutGrid className="w-3.5 h-3.5 shrink-0" />
      <input
        type="range"
        min={MIN_LIBRARY_COLUMNS}
        max={MAX_LIBRARY_COLUMNS}
        step={1}
        value={cols}
        onChange={(e) => setPref("libraryColumns", Number(e.target.value))}
        className="w-20 accent-we-teal"
        aria-label="Items per row"
      />
      <span className="text-[11px] tabular-nums w-3">{cols}</span>
    </label>
  );
}
