import { Diamond } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useEditor } from "@/state/editor";
import type { Clip, Keyframe, MediaClip } from "@/types";

type Property = "volume" | "opacity" | "speed" | "xPct" | "yPct" | "scale" | "rotation" | "tilt";

const PROPERTIES: { key: Property; label: string; unit: string; format: (v: number) => string }[] = [
  { key: "volume",   label: "Volume",   unit: "%", format: (v) => `${Math.round(v * 100)}%` },
  { key: "opacity",  label: "Opacity",  unit: "%", format: (v) => `${Math.round(v * 100)}%` },
  { key: "speed",    label: "Speed",    unit: "%", format: (v) => `${Math.round(v * 100)}%` },
  { key: "xPct",     label: "X",        unit: "%", format: (v) => `${Math.round(v)}%` },
  { key: "yPct",     label: "Y",        unit: "%", format: (v) => `${Math.round(v)}%` },
  { key: "scale",    label: "Zoom",     unit: "%", format: (v) => `${Math.round(v * 100)}%` },
  { key: "rotation", label: "Rotation", unit: "°", format: (v) => `${Math.round(v)}°` },
  { key: "tilt",     label: "Tilt",     unit: "°", format: (v) => `${Math.round(v)}°` },
];

const PADDING_LEFT = 32;
const PADDING_RIGHT = 16;
const GRAPH_HEIGHT = 140;
const HEADER_HEIGHT = 32;

// Keyframes tab of the right-hand panel, next to Properties (#46). It used to
// be a strip between the preview and the timeline that appeared on every clip
// selection and shoved the whole top half of the window up and down.
export function KeyframesTab({ clip }: { clip: Clip | null }) {
  if (!clip || clip.kind === "text") {
    return (
      <div className="h-full grid place-items-center text-center px-6 text-we-muted">
        <div className="flex flex-col items-center gap-2">
          <Diamond className="w-8 h-8" />
          <p className="text-sm">
            {clip ? "Text clips have no keyframe graph." : "Select a single clip to see its keyframes."}
          </p>
        </div>
      </div>
    );
  }
  return (
    <div className="pt-3">
      <KeyframeGraph clip={clip as MediaClip} />
    </div>
  );
}

function KeyframeGraph({ clip }: { clip: MediaClip }) {
  const [prop, setProp] = useState<Property>("volume");
  const playheadSec = useEditor((s) => s.playheadSec);
  const setPlayhead = useEditor((s) => s.setPlayhead);
  const containerRef = useRef<HTMLDivElement>(null);

  const localPlayhead = playheadSec - clip.startSec;
  const dur = clip.durationSec;

  const hasTransformKfs = (clip.keyframes ?? []).length > 0;
  const hasVolumeKfs = (clip.volumeKeyframes ?? []).length > 0;

  const availableProps = useMemo(() => {
    return PROPERTIES.filter((p) => {
      if (p.key === "volume" || p.key === "speed") return clip.kind !== "image";
      return clip.kind !== "audio";
    });
  }, [clip.kind]);

  const { points, minVal, maxVal } = useMemo(() => {
    if (prop === "volume") {
      const kfs = clip.volumeKeyframes ?? [];
      if (kfs.length === 0) {
        return { points: [{ t: 0, v: clip.volume }, { t: dur, v: clip.volume }], minVal: 0, maxVal: Math.max(clip.volume * 1.2, 1) };
      }
      const pts = kfs.map((k) => ({ t: k.tSec, v: k.volume }));
      const vals = pts.map((p) => p.v);
      const lo = Math.min(...vals, 0);
      const hi = Math.max(...vals, 1);
      const pad = (hi - lo) * 0.15 || 0.2;
      return { points: pts, minVal: lo, maxVal: hi + pad };
    }
    if (prop === "speed") {
      const kfs = clip.speedKeyframes ?? [];
      const pts = kfs.length
        ? kfs.map((k) => ({ t: k.tSec, v: k.speed }))
        : [{ t: 0, v: clip.speed ?? 1 }, { t: dur, v: clip.speed ?? 1 }];
      return { points: pts, minVal: 0, maxVal: Math.max(...pts.map((p) => p.v), 1) * 1.2 };
    }
    const kfs = clip.keyframes ?? [];
    if (prop === "opacity") {
      const pts = kfs.length
        ? kfs.map((k) => ({ t: k.tSec, v: k.opacity ?? clip.opacity }))
        : [{ t: 0, v: clip.opacity }, { t: dur, v: clip.opacity }];
      return { points: pts, minVal: 0, maxVal: 1.2 };
    }
    if (kfs.length === 0) {
      const staticVal = (clip as unknown as Record<string, number>)[prop];
      return { points: [{ t: 0, v: staticVal }, { t: dur, v: staticVal }], minVal: staticVal - 10, maxVal: staticVal + 10 };
    }
    const pts = kfs.map((k) => ({ t: k.tSec, v: k[prop as keyof Keyframe] as number }));
    const vals = pts.map((p) => p.v);
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const pad = (hi - lo) * 0.15 || 10;
    return { points: pts, minVal: lo - pad, maxVal: hi + pad };
  }, [clip, prop, dur]);

  const tToX = useCallback(
    (t: number, width: number) => {
      const graphW = width - PADDING_LEFT - PADDING_RIGHT;
      return PADDING_LEFT + (t / dur) * graphW;
    },
    [dur],
  );

  const vToY = useCallback(
    (v: number) => {
      const range = maxVal - minVal || 1;
      return GRAPH_HEIGHT - ((v - minVal) / range) * GRAPH_HEIGHT;
    },
    [minVal, maxVal],
  );

  const onGraphClick = (e: React.MouseEvent) => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const graphW = rect.width - PADDING_LEFT - PADDING_RIGHT;
    const t = ((x - PADDING_LEFT) / graphW) * dur;
    if (t >= 0 && t <= dur) {
      setPlayhead(clip.startSec + t);
    }
  };

  // Draw in real pixels so labels don't stretch in the narrow side panel.
  const [width, setWidth] = useState(300);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const w = Math.round(entry.contentRect.width);
      if (w > 0) setWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const linePath = points.length >= 2
    ? points.map((p, i) => `${i === 0 ? "M" : "L"} ${tToX(p.t, width)} ${vToY(p.v)}`).join(" ")
    : "";

  const isKf =
    prop === "volume" ? hasVolumeKfs : prop === "speed" ? (clip.speedKeyframes ?? []).length > 0 : hasTransformKfs;

  const ticks = useMemo(() => {
    const result: number[] = [];
    const step = dur <= 2 ? 0.5 : dur <= 10 ? 1 : dur <= 30 ? 5 : 10;
    for (let t = 0; t <= dur; t += step) result.push(t);
    if (result[result.length - 1] < dur - step * 0.1) result.push(dur);
    return result;
  }, [dur]);

  const propMeta = PROPERTIES.find((p) => p.key === prop)!;

  return (
    <div className="px-3 pb-3">
      <div className="flex items-center gap-1 mb-2 flex-wrap">
        {availableProps.map((p) => (
          <button
            key={p.key}
            onClick={() => setProp(p.key)}
            className={[
              "px-2 py-0.5 rounded text-[11px] font-medium transition-colors",
              prop === p.key
                ? "bg-we-teal text-white"
                : "bg-we-hover text-we-muted hover:text-we-ink",
            ].join(" ")}
          >
            {p.label}
          </button>
        ))}
      </div>
      <div
        ref={containerRef}
        className="w-full rounded border border-we-border bg-we-rail overflow-hidden cursor-crosshair"
        onClick={onGraphClick}
      >
        <svg
          viewBox={`0 0 ${width} ${GRAPH_HEIGHT + HEADER_HEIGHT}`}
          className="w-full"
          style={{ height: GRAPH_HEIGHT + HEADER_HEIGHT }}
          preserveAspectRatio="none"
        >
          {/* Time ruler */}
          <g className="text-we-muted">
            {ticks.map((t) => {
              const x = tToX(t, width);
              return (
                <g key={t}>
                  <line x1={x} y1={0} x2={x} y2={GRAPH_HEIGHT + HEADER_HEIGHT} stroke="currentColor" strokeOpacity={0.15} strokeWidth={1} />
                  <text x={x} y={GRAPH_HEIGHT + HEADER_HEIGHT - 6} textAnchor="middle" fill="currentColor" fontSize={9} opacity={0.6}>
                    {t.toFixed(t % 1 === 0 ? 0 : 1)}s
                  </text>
                </g>
              );
            })}
          </g>

          {/* Value grid lines */}
          {[0.25, 0.5, 0.75].map((f) => {
            const y = GRAPH_HEIGHT * (1 - f);
            return (
              <line key={f} x1={PADDING_LEFT} y1={y} x2={width - PADDING_RIGHT} y2={y} stroke="currentColor" strokeOpacity={0.08} strokeWidth={1} className="text-we-muted" />
            );
          })}

          {/* Interpolation line */}
          {linePath && (
            <path
              d={linePath}
              fill="none"
              stroke="rgb(var(--we-teal))"
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )}

          {/* Keyframe diamonds */}
          {isKf && points.map((p, i) => {
            const x = tToX(p.t, width);
            const y = vToY(p.v);
            const isAtPlayhead = Math.abs(p.t - localPlayhead) < 0.05;
            return (
              <g key={i}>
                <rect
                  x={x - 5}
                  y={y - 5}
                  width={10}
                  height={10}
                  rx={1}
                  transform={`rotate(45 ${x} ${y})`}
                  fill={isAtPlayhead ? "rgb(var(--we-teal))" : "#fff"}
                  stroke="rgb(var(--we-teal))"
                  strokeWidth={1.5}
                  className="cursor-pointer"
                />
                <text
                  x={x}
                  y={y - 10}
                  textAnchor="middle"
                  fill="rgb(var(--we-teal))"
                  fontSize={8}
                  fontWeight={500}
                  opacity={0.8}
                >
                  {propMeta.format(p.v)}
                </text>
              </g>
            );
          })}

          {/* No-keyframes hint */}
          {!isKf && (
            <text
              x={width / 2}
              y={GRAPH_HEIGHT / 2}
              textAnchor="middle"
              fill="currentColor"
              fontSize={11}
              opacity={0.4}
              className="text-we-muted"
            >
              No {propMeta.label.toLowerCase()} keyframes — flat at {propMeta.format(points[0]?.v ?? 0)}
            </text>
          )}

          {/* Playhead */}
          {localPlayhead >= 0 && localPlayhead <= dur && (
            <line
              x1={tToX(localPlayhead, width)}
              y1={0}
              x2={tToX(localPlayhead, width)}
              y2={GRAPH_HEIGHT + HEADER_HEIGHT}
              stroke="rgb(var(--we-teal))"
              strokeWidth={1.5}
              strokeDasharray="4 2"
              opacity={0.7}
            />
          )}
        </svg>
      </div>
      <p className="text-[10px] text-we-muted mt-1.5 leading-4">
        Click the graph to move the playhead. Use Properties to add/edit keyframes.
      </p>
    </div>
  );
}
