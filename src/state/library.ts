import { invoke } from "@tauri-apps/api/core";
import { appConfigDir } from "@tauri-apps/api/path";
import { create } from "zustand";
import { importPath } from "@/lib/media";
import type { MediaItem } from "@/types";

// A persistent, app-global media library: files the user uploads once and keeps
// across sessions and projects. Stored as library.json in the app config dir
// (reusing the plain fs commands, like lib/config). Items hold the imported
// MediaItem (name/thumbnail/metadata); dropping one onto the timeline clones it
// into the current project's media with a fresh id.

export type LibraryCategory = "uploads" | "backgrounds" | "extras" | "transitions";

export interface LibraryItem {
  id: string;
  category: LibraryCategory;
  media: MediaItem;
  addedAt: number;
  /** Folder path inside the category ("Music/Lo-fi"); absent = top level (#60). */
  folder?: string;
}

/** A folder inside a library category. Kept as a list so empty folders stay. */
export interface LibraryFolder {
  category: LibraryCategory;
  /** "/"-separated path, e.g. "Music" or "Music/Lo-fi". */
  path: string;
}

interface LibraryFile {
  version: 1;
  items: LibraryItem[];
  folders?: LibraryFolder[];
}

/** Folder names can't contain the path separator or be empty. */
export function cleanFolderName(name: string): string {
  return name.replace(/[\/]/g, "-").trim().slice(0, 60);
}

export function joinFolder(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

/** Is `path` the folder `base` itself or anything inside it? */
function within(path: string | undefined, base: string): boolean {
  return !!path && (path === base || path.startsWith(`${base}/`));
}

let cachedPath: string | null = null;
async function libraryPath(): Promise<string> {
  if (cachedPath) return cachedPath;
  const dir = await appConfigDir();
  cachedPath = `${dir.replace(/\\/g, "/").replace(/\/$/, "")}/library.json`;
  return cachedPath;
}

async function persist(items: LibraryItem[], folders: LibraryFolder[]) {
  try {
    const path = await libraryPath();
    const file: LibraryFile = { version: 1, items, folders };
    await invoke("write_project_file", { path, content: JSON.stringify(file, null, 2) });
  } catch (err) {
    console.error("Failed to save library:", err);
  }
}

interface LibraryState {
  items: LibraryItem[];
  folders: LibraryFolder[];
  loaded: boolean;
  busy: boolean;
  load: () => Promise<void>;
  /** Import files from disk and add them to a category (and folder). */
  addFiles: (paths: string[], category: LibraryCategory, folder?: string) => Promise<void>;
  removeItem: (id: string) => void;
  /** Create `name` inside `parent` ("" = top level). Returns the new path, or null if it exists. */
  createFolder: (category: LibraryCategory, parent: string, name: string) => string | null;
  /** Rename a folder; everything inside moves with it. */
  renameFolder: (category: LibraryCategory, path: string, name: string) => void;
  /** Delete a folder. Its files and subfolders move up to the parent folder. */
  deleteFolder: (category: LibraryCategory, path: string) => void;
  moveItem: (id: string, folder: string) => void;
}

export const useLibrary = create<LibraryState>((set, get) => ({
  items: [],
  folders: [],
  loaded: false,
  busy: false,

  load: async () => {
    try {
      const path = await libraryPath();
      const text = await invoke<string>("read_project_file", { path });
      const file = JSON.parse(text) as LibraryFile;
      set({
        items: Array.isArray(file.items) ? file.items : [],
        folders: Array.isArray(file.folders) ? file.folders : [],
        loaded: true,
      });
    } catch {
      set({ loaded: true }); // no library file yet — first use
    }
  },

  addFiles: async (paths, category, folder) => {
    if (paths.length === 0) return;
    set({ busy: true });
    try {
      const added: LibraryItem[] = [];
      for (const p of paths) {
        try {
          const media = await importPath(p);
          if (media) {
            added.push({
              id: crypto.randomUUID(),
              category,
              media,
              addedAt: Date.now(),
              ...(folder ? { folder } : {}),
            });
          }
        } catch (err) {
          console.warn("Library import failed for", p, err);
        }
      }
      if (added.length > 0) {
        const items = [...get().items, ...added];
        set({ items });
        void persist(items, get().folders);
      }
    } finally {
      set({ busy: false });
    }
  },

  removeItem: (id) => {
    const items = get().items.filter((i) => i.id !== id);
    set({ items });
    void persist(items, get().folders);
  },

  createFolder: (category, parent, name) => {
    const clean = cleanFolderName(name);
    if (!clean) return null;
    const path = joinFolder(parent, clean);
    const { folders, items } = get();
    if (folders.some((f) => f.category === category && f.path === path)) return null;
    const next = [...folders, { category, path }];
    set({ folders: next });
    void persist(items, next);
    return path;
  },

  renameFolder: (category, path, name) => {
    const clean = cleanFolderName(name);
    if (!clean) return;
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const to = joinFolder(parent, clean);
    if (to === path) return;
    const { folders, items } = get();
    if (folders.some((f) => f.category === category && f.path === to)) return;
    const move = (p: string) => to + p.slice(path.length);
    const nextFolders = folders.map((f) =>
      f.category === category && within(f.path, path) ? { ...f, path: move(f.path) } : f,
    );
    const nextItems = items.map((i) =>
      i.category === category && within(i.folder, path) ? { ...i, folder: move(i.folder!) } : i,
    );
    set({ folders: nextFolders, items: nextItems });
    void persist(nextItems, nextFolders);
  },

  deleteFolder: (category, path) => {
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    // Lift the folder's contents one level: "A/B/x" -> "A/x" when deleting "A/B".
    const lift = (p: string) => (p === path ? parent : joinFolder(parent, p.slice(path.length + 1)));
    const { folders, items } = get();
    const nextFolders: LibraryFolder[] = [];
    for (const f of folders) {
      if (f.category !== category || !within(f.path, path)) nextFolders.push(f);
      else if (f.path !== path) {
        const p = lift(f.path);
        if (!nextFolders.some((g) => g.category === category && g.path === p)) nextFolders.push({ category, path: p });
      }
    }
    const nextItems = items.map((i) => {
      if (i.category !== category || !within(i.folder, path)) return i;
      const folder = lift(i.folder!);
      const { folder: _old, ...rest } = i;
      return folder ? { ...rest, folder } : rest;
    });
    set({ folders: nextFolders, items: nextItems });
    void persist(nextItems, nextFolders);
  },

  moveItem: (id, folder) => {
    const { items, folders } = get();
    const next = items.map((i) => {
      if (i.id !== id) return i;
      const { folder: _old, ...rest } = i;
      return folder ? { ...rest, folder } : rest;
    });
    set({ items: next });
    void persist(next, folders);
  },
}));
