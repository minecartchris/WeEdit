import { Monitor, Moon, RotateCcw, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import { AccountSection } from "@/components/AccountSection";
import { CollabDownloadSetting } from "@/components/CollabDownloadSetting";
import { Modal } from "@/components/ui/Modal";
import { NOTIFY_SOUNDS, playNotifySound, requestWebNotifyPermission } from "@/lib/notify";
import { isTauri } from "@/lib/platform";
import { SHORTCUT_COMMANDS, eventToCombo, formatCombo } from "@/lib/shortcuts";
import { usePrefs } from "@/state/prefs";
import type { PositionUnit, ThemeMode } from "@/types";

// App settings. Appearance (theme) + Editor (position unit) today; the Keyboard
// shortcuts section is added in the shortcuts phase.

interface Props {
  open: boolean;
  onClose: () => void;
}

export function SettingsModal({ open, onClose }: Props) {
  return (
    <Modal open={open} onClose={onClose} title="Settings" width="560px">
      <div className="p-5 flex flex-col gap-7">
        <AccountSection />
        <AppearanceSection />
        <EditorSection />
        <TimelineSection />
        <AutosaveSection />
        <PlaybackSection />
        <CaptionsSection />
        <TwitchChatSection />
        <NotificationsSection />
        <CollaborationSection />
        <PrivacySection />
        <ShortcutsSection />
      </div>
    </Modal>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <div>
        <h3 className="text-sm font-semibold text-we-ink">{title}</h3>
        {hint && <p className="text-xs text-we-muted mt-0.5">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

const THEME_OPTIONS: { value: ThemeMode; label: string; icon: typeof Sun }[] = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
];

function AppearanceSection() {
  const theme = usePrefs((s) => s.theme);
  const setTheme = usePrefs((s) => s.setTheme);

  return (
    <Section title="Appearance" hint="Choose a theme. System follows your OS setting.">
      <div className="grid grid-cols-3 gap-2">
        {THEME_OPTIONS.map(({ value, label, icon: Icon }) => {
          const active = theme === value;
          return (
            <button
              key={value}
              onClick={() => setTheme(value)}
              className={[
                "flex flex-col items-center gap-1.5 rounded-lg border px-3 py-3 text-sm transition-colors",
                active
                  ? "border-we-teal bg-we-teal/10 text-we-ink"
                  : "border-we-border text-we-muted hover:bg-we-hover hover:text-we-ink",
              ].join(" ")}
              aria-pressed={active}
            >
              <Icon className={["w-5 h-5", active ? "text-we-teal" : ""].join(" ")} />
              {label}
            </button>
          );
        })}
      </div>
    </Section>
  );
}

function ShortcutsSection() {
  const customShortcuts = usePrefs((s) => s.customShortcuts);
  const setShortcut = usePrefs((s) => s.setShortcut);
  const resetShortcuts = usePrefs((s) => s.resetShortcuts);
  const [recordingId, setRecordingId] = useState<string | null>(null);

  // While recording, the next key press (other than Escape) becomes the binding.
  useEffect(() => {
    if (!recordingId) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecordingId(null);
        return;
      }
      const combo = eventToCombo(e);
      if (!combo) return; // lone modifier — keep waiting
      setShortcut(recordingId, combo);
      setRecordingId(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recordingId, setShortcut]);

  return (
    <Section title="Keyboard shortcuts" hint="Click a shortcut to record a new key, or reset to defaults.">
      <div className="flex flex-col divide-y divide-we-border rounded-lg border border-we-border overflow-hidden">
        {SHORTCUT_COMMANDS.map((cmd) => {
          const binding = customShortcuts[cmd.id] ?? cmd.defaultBinding;
          const recording = recordingId === cmd.id;
          const overridden = customShortcuts[cmd.id] != null;
          return (
            <div key={cmd.id} className="flex items-center gap-2 px-3 py-2">
              <span className="flex-1 text-sm text-we-ink">{cmd.label}</span>
              {overridden && !recording && (
                <button
                  onClick={() => setShortcut(cmd.id, null)}
                  className="text-we-muted hover:text-we-ink p-1"
                  title="Reset to default"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
              )}
              <button
                onClick={() => setRecordingId(recording ? null : cmd.id)}
                className={[
                  "min-w-[96px] text-center text-xs font-mono rounded px-2 py-1 border transition-colors",
                  recording
                    ? "border-we-teal bg-we-teal/10 text-we-teal animate-pulse"
                    : "border-we-border text-we-ink hover:bg-we-hover",
                ].join(" ")}
              >
                {recording ? "Press keys…" : formatCombo(binding)}
              </button>
            </div>
          );
        })}
      </div>
      <button onClick={resetShortcuts} className="we-btn-ghost self-start text-xs">
        <RotateCcw className="w-3.5 h-3.5" />
        Reset all to defaults
      </button>
    </Section>
  );
}

function Toggle({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className={[
        "relative h-5 w-9 shrink-0 rounded-full transition-colors",
        on ? "bg-we-teal" : "bg-we-border",
      ].join(" ")}
    >
      <span
        className={[
          "absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white transition-transform",
          on ? "translate-x-4" : "translate-x-0",
        ].join(" ")}
      />
    </button>
  );
}

function NumberField({
  value,
  min,
  max,
  step,
  suffix,
  disabled,
  onCommit,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  suffix: string;
  disabled?: boolean;
  onCommit: (v: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    const n = Number(draft);
    if (!Number.isFinite(n)) {
      setDraft(String(value));
      return;
    }
    onCommit(Math.max(min, Math.min(max, n)));
  };
  return (
    <div className="flex items-center gap-1.5">
      <input
        type="number"
        min={min}
        max={max}
        step={step ?? 1}
        value={draft}
        disabled={disabled}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
        className="w-16 rounded border border-we-border bg-we-panel px-2 py-1 text-sm text-we-ink text-right disabled:opacity-40"
      />
      <span className="text-xs text-we-muted">{suffix}</span>
    </div>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 px-3 py-2.5">
      <div className="min-w-0">
        <div className="text-sm text-we-ink">{label}</div>
        {hint && <div className="text-[11px] text-we-muted mt-0.5">{hint}</div>}
      </div>
      {children}
    </div>
  );
}

function AutosaveSection() {
  const autosave = usePrefs((s) => s.autosave);
  const setAutosave = usePrefs((s) => s.setAutosave);

  return (
    <Section
      title="Auto-save & versions"
      hint="Saving applies once a project has been saved to disk at least once."
    >
      <div className="flex flex-col divide-y divide-we-border rounded-lg border border-we-border overflow-hidden">
        <Row label="Auto-save" hint="Write changes to disk after you stop editing.">
          <Toggle on={autosave.enabled} onChange={(enabled) => setAutosave({ enabled })} />
        </Row>
        <Row label="Save after idle" hint="How long to wait after your last edit.">
          <NumberField
            value={autosave.debounceMs / 1000}
            min={0.25}
            max={30}
            step={0.25}
            suffix="sec"
            disabled={!autosave.enabled}
            onCommit={(v) => setAutosave({ debounceMs: Math.round(v * 1000) })}
          />
        </Row>
        <Row
          label="Keep version history"
          hint="Drop a restorable checkpoint periodically while you work."
        >
          <Toggle
            on={autosave.versionsEnabled}
            onChange={(versionsEnabled) => setAutosave({ versionsEnabled })}
          />
        </Row>
        <Row label="New version every" hint="Minimum time between automatic checkpoints.">
          <NumberField
            value={autosave.versionIntervalMin}
            min={1}
            max={120}
            suffix="min"
            disabled={!autosave.versionsEnabled}
            onCommit={(versionIntervalMin) => setAutosave({ versionIntervalMin })}
          />
        </Row>
      </div>
    </Section>
  );
}

function PlaybackSection() {
  const on = usePrefs((s) => s.useLocalProxies);
  const cpuPercent = usePrefs((s) => s.optimizeCpuPercent);
  const setPref = usePrefs((s) => s.setPref);
  if (!isTauri()) return null;
  return (
    <Section title="Playback">
      <div className="flex flex-col divide-y divide-we-border rounded-lg border border-we-border overflow-hidden">
        <Row
          label="Smooth playback for big videos"
          hint="Make a small 720p editing copy of videos over 1 GB or above 1080p and play that in the preview. Export always uses the original."
        >
          <Toggle on={on} onChange={(v) => setPref("useLocalProxies", v)} />
        </Row>
        <Row
          label="CPU limit while optimizing"
          hint="The most of this computer's CPU that optimizing videos may use. At 100% it uses whatever other programs leave free. Changes apply right away."
        >
          <div className="flex items-center gap-2">
            <input
              type="range"
              min={10}
              max={100}
              step={5}
              value={cpuPercent}
              aria-label="CPU limit while optimizing"
              onChange={(e) => setPref("optimizeCpuPercent", Number(e.target.value))}
              className="w-32 accent-we-teal"
            />
            <span className="w-9 text-right text-xs tabular-nums text-we-ink">{cpuPercent}%</span>
          </div>
        </Row>
      </div>
    </Section>
  );
}

function CaptionsSection() {
  const path = usePrefs((s) => s.whisperPath);
  const setPref = usePrefs((s) => s.setPref);
  if (!isTauri()) return null;
  const pick = async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({ multiple: false, title: "Locate whisper.cpp (whisper-cli)" });
    const p = Array.isArray(picked) ? picked[0] : picked;
    if (p) setPref("whisperPath", p);
  };
  return (
    <Section
      title="Captions"
      hint="Auto-captions run whisper.cpp on this computer. Get whisper-cli from github.com/ggml-org/whisper.cpp/releases; the speech model downloads from the captions dialog."
    >
      <div className="flex items-center gap-2">
        <code className="flex-1 min-w-0 truncate rounded bg-we-panel border border-we-border px-2 py-1 text-[11px] text-we-ink">
          {path ?? "Looking on PATH (whisper-cli)"}
        </code>
        <button onClick={() => void pick()} className="we-btn text-xs py-1 shrink-0">
          Locate…
        </button>
        {path && (
          <button onClick={() => setPref("whisperPath", null)} className="we-btn text-xs py-1 shrink-0">
            Reset
          </button>
        )}
      </div>
    </Section>
  );
}

function TwitchChatSection() {
  const path = usePrefs((s) => s.twitchDownloaderPath);
  const setPref = usePrefs((s) => s.setPref);
  if (!isTauri()) return null;
  const pick = async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({ multiple: false, title: "Locate TwitchDownloaderCLI" });
    const p = Array.isArray(picked) ? picked[0] : picked;
    if (p) setPref("twitchDownloaderPath", p);
  };
  return (
    <Section
      title="Twitch chat"
      hint="Chat replay overlays and chat-spike highlights use TwitchDownloaderCLI (github.com/lay295/TwitchDownloader/releases)."
    >
      <div className="flex items-center gap-2">
        <code className="flex-1 min-w-0 truncate rounded bg-we-panel border border-we-border px-2 py-1 text-[11px] text-we-ink">
          {path ?? "Looking on PATH (TwitchDownloaderCLI)"}
        </code>
        <button onClick={() => void pick()} className="we-btn text-xs py-1 shrink-0">
          Locate…
        </button>
        {path && (
          <button onClick={() => setPref("twitchDownloaderPath", null)} className="we-btn text-xs py-1 shrink-0">
            Reset
          </button>
        )}
      </div>
    </Section>
  );
}

function NotificationsSection() {
  const chat = usePrefs((s) => s.notifyChat);
  const exp = usePrefs((s) => s.notifyExport);
  const sound = usePrefs((s) => s.notifySound);
  const soundPath = usePrefs((s) => s.notifySoundPath);
  const volume = usePrefs((s) => s.notifyVolume);
  const setPref = usePrefs((s) => s.setPref);
  const sounds = isTauri() ? NOTIFY_SOUNDS : NOTIFY_SOUNDS.filter((s) => s.id !== "custom");
  const turnOn = (key: "notifyChat" | "notifyExport", v: boolean) => {
    setPref(key, v);
    if (v) void requestWebNotifyPermission();
  };
  const pickSound = async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({
      multiple: false,
      title: "Choose a notification sound",
      filters: [{ name: "Audio", extensions: ["mp3", "wav", "ogg", "m4a", "flac"] }],
    });
    const p = Array.isArray(picked) ? picked[0] : picked;
    if (p) {
      setPref("notifySoundPath", p);
      setPref("notifySound", "custom");
      void playNotifySound("custom", volume, p);
    }
  };
  return (
    <Section
      title="Notifications"
      hint="Plays a sound, and shows a system notification when WeEdit isn't the window you're using."
    >
      <div className="flex flex-col divide-y divide-we-border rounded-lg border border-we-border overflow-hidden">
        <Row label="Chat messages" hint="When someone in your collaboration sends a message.">
          <Toggle on={chat} onChange={(v) => turnOn("notifyChat", v)} />
        </Row>
        <Row label="Exports" hint="When an export finishes or fails.">
          <Toggle on={exp} onChange={(v) => turnOn("notifyExport", v)} />
        </Row>
        <Row label="Sound">
          <div className="flex items-center gap-2">
            <select
              value={sound}
              onChange={(e) => {
                const v = e.target.value as typeof sound;
                if (v === "custom" && !soundPath) {
                  void pickSound();
                  return;
                }
                setPref("notifySound", v);
                void playNotifySound(v, volume, soundPath);
              }}
              className="we-input text-xs py-1"
            >
              {sounds.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
            <button onClick={() => void playNotifySound()} className="we-btn text-xs py-1">
              Test
            </button>
          </div>
        </Row>
        {sound === "custom" && isTauri() && (
          <Row label="Sound file" hint={soundPath ?? "None chosen"}>
            <button onClick={() => void pickSound()} className="we-btn text-xs py-1 shrink-0">
              Choose…
            </button>
          </Row>
        )}
        <Row label="Volume">
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={volume}
            onChange={(e) => setPref("notifyVolume", Number(e.target.value))}
            onPointerUp={() => void playNotifySound()}
            className="w-32 accent-we-teal"
          />
        </Row>
      </div>
    </Section>
  );
}

function CollaborationSection() {
  if (!isTauri()) return null;
  return (
    <Section title="Collaboration" hint="Where media from collaborators is saved when you join their session.">
      <CollabDownloadSetting />
    </Section>
  );
}

function PrivacySection() {
  const share = usePrefs((s) => s.shareUsageStats);
  const setShare = usePrefs((s) => s.setShareUsageStats);
  return (
    <Section title="Privacy">
      <div className="flex flex-col divide-y divide-we-border rounded-lg border border-we-border overflow-hidden">
        <Row
          label="Count me as a WeEdit user"
          hint="Once a day, send an anonymous random install ID, the app version and your OS so the website can show how many people use WeEdit. No project, file or account data is ever sent."
        >
          <Toggle on={share} onChange={setShare} />
        </Row>
      </div>
    </Section>
  );
}

function TimelineSection() {
  const zoomToPlayhead = usePrefs((s) => s.zoomToPlayhead);
  const setZoomToPlayhead = usePrefs((s) => s.setZoomToPlayhead);

  return (
    <Section title="Timeline">
      <div className="flex flex-col divide-y divide-we-border rounded-lg border border-we-border overflow-hidden">
        <Row
          label="Zoom to playhead"
          hint="Alt+scroll and the zoom slider keep the playhead in place. Off: Alt+scroll zooms on the mouse pointer."
        >
          <Toggle on={zoomToPlayhead} onChange={setZoomToPlayhead} />
        </Row>
      </div>
    </Section>
  );
}

const UNIT_OPTIONS: { value: PositionUnit; label: string; hint: string }[] = [
  { value: "percent", label: "Percent (%)", hint: "Position relative to the frame" },
  { value: "pixels", label: "Pixels (px)", hint: "Position in absolute pixels" },
];

function EditorSection() {
  const unit = usePrefs((s) => s.positionUnit);
  const setUnit = usePrefs((s) => s.setPositionUnit);

  return (
    <Section
      title="Editor"
      hint="Units used for position (X / Y) in the Inspector."
    >
      <div className="grid grid-cols-2 gap-2">
        {UNIT_OPTIONS.map(({ value, label, hint }) => {
          const active = unit === value;
          return (
            <button
              key={value}
              onClick={() => setUnit(value)}
              className={[
                "flex flex-col items-start gap-0.5 rounded-lg border px-3 py-2.5 text-left transition-colors",
                active
                  ? "border-we-teal bg-we-teal/10"
                  : "border-we-border hover:bg-we-hover",
              ].join(" ")}
              aria-pressed={active}
            >
              <span className="text-sm font-medium text-we-ink">{label}</span>
              <span className="text-[11px] text-we-muted">{hint}</span>
            </button>
          );
        })}
      </div>
    </Section>
  );
}
