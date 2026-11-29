import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { isTauri } from "@/lib/platform";
import { useChat } from "@/state/chat";
import { useExports } from "@/state/exports";
import { usePrefs } from "@/state/prefs";

// Desktop notifications + sounds (#62): a collaborator's chat message, and an
// export that finished or failed. The sound always plays (the user picks it in
// Settings); the system notification only shows when WeEdit isn't the focused
// window — if you're looking at the app you don't need a toast as well.

export type NotifySound = "chime" | "pop" | "ding" | "bell" | "none" | "custom";

export const NOTIFY_SOUNDS: Array<{ id: NotifySound; label: string }> = [
  { id: "chime", label: "Chime" },
  { id: "pop", label: "Pop" },
  { id: "ding", label: "Ding" },
  { id: "bell", label: "Bell" },
  { id: "custom", label: "Custom file…" },
  { id: "none", label: "No sound" },
];

let ctx: AudioContext | null = null;

function tone(ac: AudioContext, freq: number, at: number, dur: number, gain: number, type: OscillatorType = "sine") {
  const osc = ac.createOscillator();
  const g = ac.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, at);
  g.gain.setValueAtTime(0, at);
  g.gain.linearRampToValueAtTime(gain, at + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  osc.connect(g).connect(ac.destination);
  osc.start(at);
  osc.stop(at + dur + 0.05);
}

/** Play the chosen notification sound (also used by Settings' "Test" button). */
export async function playNotifySound(
  sound: NotifySound = usePrefs.getState().notifySound,
  volume: number = usePrefs.getState().notifyVolume,
  customPath: string | null = usePrefs.getState().notifySoundPath,
): Promise<void> {
  if (sound === "none" || volume <= 0) return;
  try {
    if (sound === "custom") {
      if (!customPath) return;
      const src = isTauri() ? convertFileSrc(customPath) : customPath;
      const a = new Audio(src);
      a.volume = Math.min(1, volume);
      await a.play();
      return;
    }
    ctx ??= new AudioContext();
    if (ctx.state === "suspended") await ctx.resume();
    const t = ctx.currentTime + 0.01;
    const v = 0.35 * Math.min(1, volume);
    switch (sound) {
      case "chime":
        tone(ctx, 880, t, 0.35, v);
        tone(ctx, 1318.5, t + 0.12, 0.5, v * 0.8);
        break;
      case "pop":
        tone(ctx, 520, t, 0.09, v, "triangle");
        tone(ctx, 780, t + 0.03, 0.08, v * 0.6, "triangle");
        break;
      case "ding":
        tone(ctx, 1568, t, 0.7, v * 0.8);
        tone(ctx, 3136, t, 0.25, v * 0.15);
        break;
      case "bell":
        tone(ctx, 660, t, 1.2, v);
        tone(ctx, 1320, t, 0.8, v * 0.35);
        tone(ctx, 1980, t, 0.5, v * 0.15);
        break;
    }
  } catch (err) {
    console.warn("notification sound failed:", err);
  }
}

async function showSystemNotification(title: string, body: string): Promise<void> {
  if (document.hasFocus()) return;
  try {
    if (isTauri()) {
      await invoke("os_notify", { title, body });
    } else if ("Notification" in window && Notification.permission === "granted") {
      new Notification(title, { body, silent: true });
    }
  } catch (err) {
    console.warn("system notification failed:", err);
  }
}

export function notify(title: string, body: string): void {
  void playNotifySound();
  void showSystemNotification(title, body);
}

/** Browser editor only: ask once for permission to show notifications. */
export async function requestWebNotifyPermission(): Promise<void> {
  if (isTauri() || !("Notification" in window)) return;
  if (Notification.permission === "default") {
    try {
      await Notification.requestPermission();
    } catch {
      /* ignored — the sound still plays */
    }
  }
}

let started = false;

/** Watch chat + exports and notify. Call once after prefs have loaded. */
export function initNotifications(): void {
  if (started) return;
  started = true;

  // Chat: notify for messages from others that arrive after we joined. The
  // history a session hands us on join arrives together with our client id,
  // so a client-id change marks everything present as already seen.
  let seen = new Set(useChat.getState().messages.map((m) => m.id));
  useChat.subscribe((s, prev) => {
    if (s.selfClientId !== prev.selfClientId) {
      seen = new Set(s.messages.map((m) => m.id));
      return;
    }
    if (s.messages === prev.messages) return;
    const fresh = s.messages.filter((m) => !seen.has(m.id));
    for (const m of fresh) seen.add(m.id);
    const fromOthers = fresh.filter((m) => m.clientId !== s.selfClientId);
    if (fromOthers.length === 0 || !usePrefs.getState().notifyChat) return;
    // Chat open and the window focused: you're already reading it.
    if (s.open && document.hasFocus()) return;
    const last = fromOthers[fromOthers.length - 1];
    const text = last.text.length > 140 ? `${last.text.slice(0, 137)}…` : last.text;
    notify(`${last.name} in WeEdit`, fromOthers.length > 1 ? `${text} (+${fromOthers.length - 1} more)` : text);
  });

  // Exports: one notification per job when it leaves "running".
  useExports.subscribe((s, prev) => {
    const job = s.active;
    if (!job || !usePrefs.getState().notifyExport) return;
    const before = prev.active?.id === job.id ? prev.active.status : undefined;
    if (before === job.status) return;
    const name = job.outputPath.split(/[\\/]/).pop() ?? job.outputPath;
    if (job.status === "complete") notify("Export finished", name);
    else if (job.status === "error") notify("Export failed", job.error?.split("\n")[0] ?? name);
  });
}
