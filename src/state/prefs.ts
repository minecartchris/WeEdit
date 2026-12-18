import { create } from "zustand";
import { loadConfig, saveConfig } from "@/lib/config";
import type { AutosavePrefs, PanelSizes, PositionUnit, ThemeMode, UiPrefs } from "@/types";

// App-global UI preferences (theme, editor unit, custom shortcuts, panel sizes).
// Distinct from the per-project `editor` store — these persist to config.json
// via lib/config and apply across every project.

const DEFAULT_PANEL_SIZES: PanelSizes = {
  libraryPx: 380,
  inspectorPx: 300,
  timelinePx: 300,
};

const DEFAULT_AUTOSAVE: AutosavePrefs = {
  enabled: true,
  debounceMs: 1500,
  versionsEnabled: true,
  versionIntervalMin: 5,
};

const DEFAULTS: UiPrefs = {
  theme: "system",
  positionUnit: "percent",
  customShortcuts: {},
  panelSizes: DEFAULT_PANEL_SIZES,
  autosave: DEFAULT_AUTOSAVE,
  zoomToPlayhead: false,
  sidebarLabels: true,
  snapPlayhead: true,
  keyframeEditorOpen: true,
  collabMediaTemp: true,
  collabMediaDir: null,
  shareUsageStats: true,
  useLocalProxies: true,
  optimizeCpuPercent: 100,
  whisperPath: null,
  captionLanguage: "auto",
  twitchDownloaderPath: null,
  notifyChat: true,
  notifyExport: true,
  notifySound: "chime",
  notifySoundPath: null,
  notifyVolume: 0.7,
  libraryColumns: 4,
};

interface PrefsState extends UiPrefs {
  loaded: boolean;
  load: () => Promise<void>;
  setTheme: (theme: ThemeMode) => void;
  setPositionUnit: (unit: PositionUnit) => void;
  setShortcut: (commandId: string, combo: string | null) => void;
  resetShortcuts: () => void;
  /** Live update during a splitter drag — does NOT hit disk. */
  setPanelSize: (key: keyof PanelSizes, px: number) => void;
  /** Persist the current panel sizes (call once on splitter release). */
  savePanelSizes: () => void;
  /** Patch autosave prefs and persist. */
  setAutosave: (patch: Partial<AutosavePrefs>) => void;
  setZoomToPlayhead: (on: boolean) => void;
  setSidebarLabels: (on: boolean) => void;
  setSnapPlayhead: (on: boolean) => void;
  setKeyframeEditorOpen: (on: boolean) => void;
  setCollabMediaTemp: (on: boolean) => void;
  setCollabMediaDir: (dir: string | null) => void;
  setShareUsageStats: (on: boolean) => void;
  /** Set and persist any single preference. */
  setPref: <K extends keyof UiPrefs>(key: K, value: UiPrefs[K]) => void;
}

// Apply the theme to <html>: toggles the `dark` class Tailwind keys off and
// records the raw mode in data-theme. "system" follows the OS preference.
function applyTheme(theme: ThemeMode) {
  const root = document.documentElement;
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const dark = theme === "dark" || (theme === "system" && prefersDark);
  root.classList.toggle("dark", dark);
  root.dataset.theme = theme;
}

let systemThemeBound = false;
function bindSystemTheme(get: () => PrefsState) {
  if (systemThemeBound) return;
  systemThemeBound = true;
  window
    .matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", () => {
      if (get().theme === "system") applyTheme("system");
    });
}

// Merge a prefs patch into the persisted config without clobbering other keys.
// Saves are read-modify-write on the whole config file, so two running at once
// would each write back the other's stale copy and lose a change (several prefs
// set together — e.g. settings arriving from sync — kept only the last one).
// Chain them so each starts from the previous one's result.
let persistChain: Promise<void> = Promise.resolve();
function persist(patch: Partial<UiPrefs>): Promise<void> {
  persistChain = persistChain.then(async () => {
    try {
      const cfg = await loadConfig();
      await saveConfig({ ...cfg, ui: { ...cfg.ui, ...patch } });
    } catch (err) {
      console.error("Failed to persist UI prefs:", err);
    }
  });
  return persistChain;
}

export const usePrefs = create<PrefsState>((set, get) => ({
  ...DEFAULTS,
  loaded: false,

  load: async () => {
    bindSystemTheme(get);
    try {
      const cfg = await loadConfig();
      const ui = cfg.ui ?? {};
      const merged: UiPrefs = {
        theme: ui.theme ?? DEFAULTS.theme,
        positionUnit: ui.positionUnit ?? DEFAULTS.positionUnit,
        customShortcuts: ui.customShortcuts ?? {},
        panelSizes: { ...DEFAULT_PANEL_SIZES, ...(ui.panelSizes ?? {}) },
        autosave: { ...DEFAULT_AUTOSAVE, ...(ui.autosave ?? {}) },
        zoomToPlayhead: ui.zoomToPlayhead ?? DEFAULTS.zoomToPlayhead,
        sidebarLabels: ui.sidebarLabels ?? DEFAULTS.sidebarLabels,
        snapPlayhead: ui.snapPlayhead ?? DEFAULTS.snapPlayhead,
        keyframeEditorOpen: ui.keyframeEditorOpen ?? DEFAULTS.keyframeEditorOpen,
        collabMediaTemp: ui.collabMediaTemp ?? DEFAULTS.collabMediaTemp,
        collabMediaDir: ui.collabMediaDir ?? DEFAULTS.collabMediaDir,
        shareUsageStats: ui.shareUsageStats ?? DEFAULTS.shareUsageStats,
        useLocalProxies: ui.useLocalProxies ?? DEFAULTS.useLocalProxies,
        optimizeCpuPercent: ui.optimizeCpuPercent ?? DEFAULTS.optimizeCpuPercent,
        whisperPath: ui.whisperPath ?? DEFAULTS.whisperPath,
        captionLanguage: ui.captionLanguage ?? DEFAULTS.captionLanguage,
        twitchDownloaderPath: ui.twitchDownloaderPath ?? DEFAULTS.twitchDownloaderPath,
        notifyChat: ui.notifyChat ?? DEFAULTS.notifyChat,
        notifyExport: ui.notifyExport ?? DEFAULTS.notifyExport,
        notifySound: ui.notifySound ?? DEFAULTS.notifySound,
        notifySoundPath: ui.notifySoundPath ?? DEFAULTS.notifySoundPath,
        notifyVolume: ui.notifyVolume ?? DEFAULTS.notifyVolume,
        libraryColumns: ui.libraryColumns ?? DEFAULTS.libraryColumns,
      };
      set({ ...merged, loaded: true });
      applyTheme(merged.theme);
    } catch (err) {
      console.error("Failed to load UI prefs:", err);
      set({ loaded: true });
      applyTheme(get().theme);
    }
  },

  setTheme: (theme) => {
    set({ theme });
    applyTheme(theme);
    void persist({ theme });
  },
  setPositionUnit: (positionUnit) => {
    set({ positionUnit });
    void persist({ positionUnit });
  },
  setShortcut: (commandId, combo) =>
    set((s) => {
      const next = { ...s.customShortcuts };
      if (combo == null || combo === "") delete next[commandId];
      else next[commandId] = combo;
      void persist({ customShortcuts: next });
      return { customShortcuts: next };
    }),
  resetShortcuts: () => {
    set({ customShortcuts: {} });
    void persist({ customShortcuts: {} });
  },
  setPanelSize: (key, px) =>
    set((s) => ({ panelSizes: { ...s.panelSizes, [key]: Math.round(px) } })),
  savePanelSizes: () => void persist({ panelSizes: get().panelSizes }),
  setAutosave: (patch) =>
    set((s) => {
      const autosave = { ...s.autosave, ...patch };
      void persist({ autosave });
      return { autosave };
    }),
  setZoomToPlayhead: (zoomToPlayhead) => {
    set({ zoomToPlayhead });
    void persist({ zoomToPlayhead });
  },
  setSidebarLabels: (sidebarLabels) => {
    set({ sidebarLabels });
    void persist({ sidebarLabels });
  },
  setSnapPlayhead: (snapPlayhead) => {
    set({ snapPlayhead });
    void persist({ snapPlayhead });
  },
  setKeyframeEditorOpen: (keyframeEditorOpen) => {
    set({ keyframeEditorOpen });
    void persist({ keyframeEditorOpen });
  },
  setCollabMediaTemp: (collabMediaTemp) => {
    set({ collabMediaTemp });
    void persist({ collabMediaTemp });
  },
  setCollabMediaDir: (collabMediaDir) => {
    set({ collabMediaDir });
    void persist({ collabMediaDir });
  },
  setShareUsageStats: (shareUsageStats) => {
    set({ shareUsageStats });
    void persist({ shareUsageStats });
  },
  setPref: (key, value) => {
    set({ [key]: value } as Partial<PrefsState>);
    void persist({ [key]: value } as Partial<UiPrefs>);
  },
}));

/**
 * Ask for a folder to save collaboration downloads into. Resolves to the
 * chosen path (also saved as the preference), or null if cancelled.
 */
export async function pickCollabMediaDir(): Promise<string | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    directory: true,
    multiple: false,
    title: "Where should media from collaborators be saved?",
    defaultPath: usePrefs.getState().collabMediaDir ?? undefined,
  });
  const dir = Array.isArray(picked) ? picked[0] ?? null : picked;
  if (dir) usePrefs.getState().setCollabMediaDir(dir);
  return dir ?? null;
}
