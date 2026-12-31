import { memo, useEffect, useRef, useState } from "react";
import { clipTimeAt, sourceSpan } from "@/lib/clips";
import { filmFrame, filmStep, useFilmFrames } from "@/lib/filmstrip";
import type { MediaClip, MediaItem } from "@/types";

/** Pictures drawn beyond each side of the visible timeline, in px. */
const OVERSCAN_PX = 300;

/** Nearest ancestor that scrolls sideways: the timeline. */
function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(p).overflowX)) return p;
  }
  return null;
}

/**
 * Stills along a video clip, each showing the footage where it starts, so you
 * can spot a part without scrubbing (#75). Zooming in shows more of them. Only
 * the stretch on screen is drawn; a zoomed-in VOD can be millions of px wide.
 */
export const Filmstrip = memo(function Filmstrip({ clip, media }: { clip: MediaClip; media: MediaItem }) {
  const ref = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ from: 0, to: 0, width: 0, height: 0 });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const scroller = scrollerOf(el);
    let raf = 0;
    const measure = () => {
      raf = 0;
      const box = el.getBoundingClientRect();
      const port = scroller?.getBoundingClientRect() ?? { left: 0, right: window.innerWidth };
      // In coarse steps, so scrolling doesn't re-render on every pixel.
      const snap = (px: number) => Math.round(px / 100) * 100;
      const next = {
        from: Math.max(0, snap(port.left - box.left - OVERSCAN_PX)),
        to: Math.min(Math.ceil(box.width), Math.max(0, snap(port.right - box.left + OVERSCAN_PX))),
        width: box.width,
        height: box.height,
      };
      setView((v) =>
        v.from === next.from && v.to === next.to && v.width === next.width && v.height === next.height ? v : next,
      );
    };
    const schedule = () => {
      raf ||= requestAnimationFrame(measure);
    };
    measure();
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    if (scroller) ro.observe(scroller);
    scroller?.addEventListener("scroll", schedule, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      scroller?.removeEventListener("scroll", schedule);
    };
    // Moving the clip changes what's on screen without a scroll or resize.
  }, [clip.startSec]);

  const tiles: { left: number; width: number; sec: number }[] = [];
  const span = sourceSpan(clip);
  if (view.to > view.from && view.height > 0 && span > 0) {
    const aspect = media.width && media.height ? media.width / media.height : 16 / 9;
    const step = filmStep(view.width / span, Math.max(48, view.height * aspect));
    const first = clip.sourceInSec;
    const xAt = (sec: number) => (clipTimeAt(clip, sec - first) / clip.durationSec) * view.width;
    for (let k = Math.floor(first / step); k * step < first + span; k++) {
      const left = Math.max(0, xAt(k * step));
      const right = Math.min(view.width, xAt((k + 1) * step));
      if (right <= view.from || right <= left) continue;
      if (left >= view.to) break;
      // The first one starts mid-step: show the clip's own first frame.
      const sec = k * step < first ? Math.ceil(first * 2) / 2 : k * step;
      tiles.push({ left, width: right - left, sec });
    }
  }
  useFilmFrames(media, tiles.map((t) => t.sec));

  return (
    <div ref={ref} data-filmstrip className="absolute inset-0 overflow-hidden">
      {tiles.map((t) => {
        const frame = filmFrame(media, t.sec);
        const image = frame ?? media.thumbnail;
        return (
          <div
            key={t.sec}
            className={["absolute inset-y-0 bg-cover bg-center", frame ? "opacity-90" : "opacity-30"].join(" ")}
            style={{ left: t.left, width: t.width, backgroundImage: image ? `url(${image})` : undefined }}
          />
        );
      })}
    </div>
  );
});
