import { Check, Download, Film, Loader2, X } from "lucide-react";
import { useMemo, useState } from "react";
import { LATEST_RELEASE_URL as DOWNLOAD_URL } from "@/lib/links";
import { EXPORT_PRESETS, defaultPresetForAspect } from "@/lib/exportFfmpeg";
import { notify } from "@/lib/notify";
import { cancelWebExport, downloadBlob, runWebExport, webExportSupported, type WebExportProgress } from "@/lib/webExport";
import { useEditor } from "@/state/editor";
import { usePrefs } from "@/state/prefs";

// Export in the browser (ffmpeg.wasm). Loaded only by the web build.

type Phase =
  | { kind: "idle" }
  | { kind: "running"; progress: WebExportProgress; startedAt: number }
  | { kind: "done"; fileName: string; sizeMb: number; blob: Blob }
  | { kind: "error"; message: string };

function fmtTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "–";
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m > 0 ? `${m}m ${s.toString().padStart(2, "0")}s` : `${s}s`;
}

export default function WebExportPanel() {
  const project = useEditor((s) => s.project);
  const clipCount = useEditor((s) => Object.keys(s.clips).length);
  const presets = useMemo(() => [defaultPresetForAspect(project.aspectRatio), ...EXPORT_PRESETS], [project.aspectRatio]);
  const [presetId, setPresetId] = useState(presets[0].id);
  const [reframe, setReframe] = useState<"fit" | "fill">("fill");
  const [name, setName] = useState(() => (project.name || "WeEdit export").replace(/[\\/:*?"<>|]+/g, "-"));
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });

  const preset = presets.find((p) => p.id === presetId) ?? presets[0];
  const shapeDiffers =
    Math.abs(project.width / Math.max(1, project.height) - preset.width / Math.max(1, preset.height)) > 0.01;

  const start = async () => {
    const fileName = `${name.trim() || "WeEdit export"}.mp4`;
    const startedAt = Date.now();
    setPhase({ kind: "running", progress: { percent: 0, outTimeSec: 0, phase: "loading" }, startedAt });
    try {
      const s = useEditor.getState();
      const blob = await runWebExport(
        { project: s.project, tracks: s.tracks, clips: s.clips, media: s.media },
        {
          width: preset.width,
          height: preset.height,
          fps: preset.fps,
          cq: preset.cq,
          audioBitrateKbps: preset.audioBitrateKbps,
          reframe: shapeDiffers ? reframe : "fit",
          reframeFocus: 0.5,
        },
        fileName,
        (progress) => setPhase({ kind: "running", progress, startedAt }),
      );
      downloadBlob(blob, fileName);
      setPhase({ kind: "done", fileName, sizeMb: blob.size / 1e6, blob });
      if (usePrefs.getState().notifyExport) notify("Export finished", fileName);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setPhase(message === "Export cancelled." ? { kind: "idle" } : { kind: "error", message });
      if (message !== "Export cancelled." && usePrefs.getState().notifyExport) notify("Export failed", message.split("\n")[0]);
    }
  };

  if (!webExportSupported()) {
    return (
      <p className="text-sm text-we-ink">
        This browser can't run the exporter. Use a recent Chrome, Edge or Firefox, or{" "}
        <a href={DOWNLOAD_URL} target="_blank" rel="noreferrer" className="text-we-teal underline">
          the desktop app
        </a>
        .
      </p>
    );
  }

  const running = phase.kind === "running";

  return (
    <div className="flex flex-col gap-4 text-sm">
      <p className="text-xs text-we-muted leading-5">
        Renders right here in your browser — nothing is uploaded. It's slower than the desktop app (roughly a few
        minutes per minute of 1080p video, depending on your computer), so for long videos{" "}
        <a href={DOWNLOAD_URL} target="_blank" rel="noreferrer" className="text-we-teal underline">
          the desktop app
        </a>{" "}
        is much faster. Keep this tab open until it finishes.
      </p>

      <label className="flex flex-col gap-1">
        <span className="text-xs text-we-muted">File name</span>
        <div className="flex items-center gap-2">
          <input
            className="we-input flex-1"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
            disabled={running}
          />
          <span className="text-xs text-we-muted">.mp4</span>
        </div>
      </label>

      <label className="flex flex-col gap-1">
        <span className="text-xs text-we-muted">Format</span>
        <select value={presetId} onChange={(e) => setPresetId(e.target.value)} className="we-input" disabled={running}>
          {presets.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label} ({p.width}×{p.height})
            </option>
          ))}
        </select>
      </label>

      {shapeDiffers && (
        <div className="flex flex-col gap-1">
          <span className="text-xs text-we-muted">Framing (the format's shape differs from the project's)</span>
          <div className="flex gap-4 text-xs">
            <label className="inline-flex items-center gap-1.5">
              <input type="radio" checked={reframe === "fill"} onChange={() => setReframe("fill")} disabled={running} />
              Fill the frame (crop)
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input type="radio" checked={reframe === "fit"} onChange={() => setReframe("fit")} disabled={running} />
              Fit (black bars)
            </label>
          </div>
        </div>
      )}

      {phase.kind === "running" && <ProgressRow phase={phase} />}

      {phase.kind === "done" && (
        <div className="rounded-lg border border-we-border p-3 flex items-center gap-2">
          <Check className="w-4 h-4 text-we-teal shrink-0" />
          <span className="flex-1 text-xs">
            Done — {phase.fileName} ({phase.sizeMb.toFixed(1)} MB) was saved to your downloads.
          </span>
          <button onClick={() => downloadBlob(phase.blob, phase.fileName)} className="we-btn text-xs py-1">
            <Download className="w-3.5 h-3.5" /> Download again
          </button>
        </div>
      )}

      {phase.kind === "error" && (
        <div className="rounded-lg border border-red-300 bg-red-50/50 p-3 flex items-start gap-2">
          <X className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
          <span className="flex-1 text-xs text-red-700 whitespace-pre-wrap break-words">{phase.message}</span>
        </div>
      )}

      <div className="flex justify-end gap-2">
        {running ? (
          <button onClick={cancelWebExport} className="we-btn">
            Cancel
          </button>
        ) : (
          <button onClick={() => void start()} disabled={clipCount === 0} className="we-btn-primary disabled:opacity-50">
            <Film className="w-4 h-4" /> Export
          </button>
        )}
      </div>
    </div>
  );
}

function ProgressRow({ phase }: { phase: Extract<Phase, { kind: "running" }> }) {
  const { progress, startedAt } = phase;
  const elapsed = (Date.now() - startedAt) / 1000;
  const eta =
    progress.phase === "encoding" && progress.percent > 0.02
      ? (elapsed / progress.percent) * (1 - progress.percent)
      : NaN;
  const label =
    progress.phase === "loading"
      ? "Loading the encoder (about 30 MB, first time only)…"
      : progress.phase === "saving"
        ? "Saving…"
        : `Encoding… ${Math.round(progress.percent * 100)}%${progress.speed ? ` · ${progress.speed.toFixed(2)}x` : ""}${
            Number.isFinite(eta) ? ` · about ${fmtTime(eta)} left` : ""
          }`;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2 text-xs text-we-ink">
        <Loader2 className="w-3.5 h-3.5 animate-spin text-we-teal" />
        {label}
      </div>
      <div className="h-1.5 rounded-full bg-we-border overflow-hidden">
        <div className="h-full bg-we-teal transition-[width]" style={{ width: `${Math.round(progress.percent * 100)}%` }} />
      </div>
    </div>
  );
}
