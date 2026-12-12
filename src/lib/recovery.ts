import { invoke } from "@tauri-apps/api/core";
import { appLocalDataDir } from "@tauri-apps/api/path";
import { create } from "zustand";
import { normalizeClips } from "@/lib/clips";
import { isTauri } from "@/lib/platform";
import { openProjectFromPath, snapshotForFile, type ProjectFileV1 } from "@/lib/project";
import { useEditor } from "@/state/editor";
import { usePrefs } from "@/state/prefs";

// The page's half of crash recovery (src-tauri/src/recovery.rs does the rest).
//
// When the webview dies, for example while a laptop sleeps, the Rust side loads
// this page again. That page starts empty, so put back the project that was open.
// Autosaved projects are simply reopened. Work that autosave doesn't cover (a
// project never saved, or autosave turned off) is kept in a file of its own.

const OPEN_PROJECT_KEY = "weedit.openProject";
const UNSAVED_DEBOUNCE_MS = 3000;

interface RecoveryState {
  /** Set after a recovery, for the notice under the top bar. */
  notice: string | null;
  dismiss: () => void;
}
export const useRecovery = create<RecoveryState>((set) => ({
  notice: null,
  dismiss: () => set({ notice: null }),
}));

interface UnsavedWork {
  path: string | null;
  file: ProjectFileV1;
}

async function unsavedWorkPath(): Promise<string> {
  const base = (await appLocalDataDir()).replace(/\\/g, "/").replace(/\/$/, "");
  return `${base}/unsaved-work.json`;
}

/** Put back what was open before the crash. Returns what to tell the user. */
async function restore(): Promise<string> {
  const unsaved = await unsavedWorkPath();
  if (await invoke<boolean>("path_exists", { path: unsaved })) {
    const { path, file } = JSON.parse(await invoke<string>("read_project_file", { path: unsaved })) as UnsavedWork;
    useEditor.getState().applyLoadedProject(
      { project: file.project, media: file.media, tracks: file.tracks, clips: normalizeClips(file.clips) },
      path,
      null,
    );
    return "The editor stopped working and was restarted. Your unsaved changes are back, so save them now.";
  }
  const path = localStorage.getItem(OPEN_PROJECT_KEY);
  if (path) {
    await openProjectFromPath(path);
    return "The editor stopped working and was restarted. Your project was reopened from the last save.";
  }
  return "The editor stopped working and was restarted.";
}

/** From here on, remember what's open and keep a copy of anything autosave won't. */
function keepTrack(): void {
  let timer: number | null = null;
  let haveCopy = true; // assume a leftover, so the first pass clears it
  let chain: Promise<void> = Promise.resolve();

  const sync = () => {
    timer = null;
    const s = useEditor.getState();
    const covered = s.projectPath != null && usePrefs.getState().autosave.enabled;
    const worthKeeping = !covered && (s.media.length > 0 || Object.keys(s.clips).length > 0);
    chain = chain
      .then(async () => {
        const path = await unsavedWorkPath();
        if (worthKeeping) {
          const work: UnsavedWork = { path: s.projectPath, file: snapshotForFile() };
          await invoke("write_project_file", { path, content: JSON.stringify(work) });
          haveCopy = true;
        } else if (haveCopy) {
          await invoke("remove_file", { path });
          haveCopy = false;
        }
      })
      .catch((err) => console.warn("Couldn't keep a copy of unsaved work:", err));
  };

  const remember = (path: string | null) => {
    if (path) localStorage.setItem(OPEN_PROJECT_KEY, path);
    else localStorage.removeItem(OPEN_PROJECT_KEY);
  };
  remember(useEditor.getState().projectPath);

  useEditor.subscribe((s, prev) => {
    if (s.projectPath !== prev.projectPath) remember(s.projectPath);
    // A manual save (autosave off) means the copy is no longer ahead of the file.
    const saved = s.lastSavedAt !== prev.lastSavedAt && s.lastSavedAt != null;
    const changed =
      s.tracks !== prev.tracks || s.clips !== prev.clips || s.media !== prev.media || s.project !== prev.project;
    if (saved) {
      if (timer != null) clearTimeout(timer);
      timer = null;
      chain = chain
        .then(async () => {
          await invoke("remove_file", { path: await unsavedWorkPath() });
          haveCopy = false;
        })
        .catch(() => {});
    } else if (changed) {
      if (timer != null) clearTimeout(timer);
      timer = window.setTimeout(sync, UNSAVED_DEBOUNCE_MS);
    }
  });
}

let started = false;

/** Call once at startup, after prefs have loaded. Desktop only. */
export async function initRecovery(): Promise<void> {
  if (started || !isTauri()) return;
  started = true;
  try {
    if (await invoke<boolean>("take_recovery")) {
      useRecovery.setState({ notice: await restore() });
    }
  } catch (err) {
    console.error("Couldn't restore the project after a crash:", err);
    useRecovery.setState({
      notice: "The editor stopped working and was restarted, but your project couldn't be reopened. Open it from the menu.",
    });
  }
  keepTrack();
}
