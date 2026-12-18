import { create } from "zustand";
import { COLLAB_API } from "@/lib/collab/config";
import { useCollab } from "@/state/collab";
import { usePrefs } from "@/state/prefs";
import type { UiPrefs } from "@/types";

// Optional WeEdit account (server/accounts.mjs). Signing in keeps your editor
// settings the same on every device — the desktop app on any OS and the browser
// editor. Nothing else is stored: no projects, no media, no email.
//
// Sync is last-writer-wins on the whole settings blob: a local change uploads a
// couple of seconds later; on start, sign-in and when the window regains focus
// the server copy is fetched and applied if it's newer than what we last saw.

const API = `${COLLAB_API}/account`;
const STORE_KEY = "weedit.account";

/** Settings that follow you between devices. Device-specific ones (tool paths,
 *  panel sizes, download folders, custom sound files, the CPU limit) stay local. */
export const SYNCED_PREFS = [
  "theme",
  "positionUnit",
  "customShortcuts",
  "autosave",
  "zoomToPlayhead",
  "sidebarLabels",
  "snapPlayhead",
  "keyframeEditorOpen",
  "collabMediaTemp",
  "shareUsageStats",
  "useLocalProxies",
  "captionLanguage",
  "notifyChat",
  "notifyExport",
  "notifySound",
  "notifyVolume",
  "libraryColumns",
] as const satisfies ReadonlyArray<keyof UiPrefs>;

type SyncedPrefs = Partial<Pick<UiPrefs, (typeof SYNCED_PREFS)[number]>>;

interface SettingsBlob {
  prefs: SyncedPrefs;
  /** Collaboration display name. */
  collabName?: string;
}

export interface AccountUser {
  id: string;
  username: string;
  createdAt: number;
}

type SyncStatus = "idle" | "syncing" | "synced" | "offline" | "error";

interface Stored {
  token: string;
  user: AccountUser;
  /** updatedAt of the settings version this device last applied or uploaded. */
  syncedAt: number;
  /** When this device last changed a synced setting (0 = nothing pending). */
  dirtyAt: number;
}

interface AccountState {
  user: AccountUser | null;
  sync: SyncStatus;
  lastSync: number | null;
  register: (username: string, password: string) => Promise<void>;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  changePassword: (current: string, next: string) => Promise<void>;
  deleteAccount: (password: string) => Promise<void>;
  syncNow: () => Promise<void>;
}

function readStored(): Stored | null {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) || "null") as Stored | null;
    return s && typeof s.token === "string" && s.user ? s : null;
  } catch {
    return null;
  }
}
function writeStored(s: Stored | null) {
  try {
    if (s) localStorage.setItem(STORE_KEY, JSON.stringify(s));
    else localStorage.removeItem(STORE_KEY);
  } catch {
    /* private mode etc. — the account just won't survive a reload */
  }
}
function patchStored(patch: Partial<Stored>) {
  const cur = readStored();
  if (cur) writeStored({ ...cur, ...patch });
}

class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

async function api<T>(method: string, route: string, body?: unknown, token?: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API}/${route}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError("Can't reach the WeEdit server. Check your connection.", 0);
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new ApiError(String(data.error || `Request failed (${res.status}).`), res.status, data);
  return data as T;
}

// ── Settings blob <-> local prefs ────────────────────────────────────────────

function collectLocal(): SettingsBlob {
  const p = usePrefs.getState();
  const prefs: Record<string, unknown> = {};
  for (const k of SYNCED_PREFS) prefs[k] = p[k];
  return { prefs: prefs as SyncedPrefs, collabName: useCollab.getState().selfName };
}

let applying = false;

function applyRemote(blob: SettingsBlob) {
  applying = true;
  try {
    const p = usePrefs.getState();
    const remote = (blob.prefs ?? {}) as Record<string, unknown>;
    for (const k of SYNCED_PREFS) {
      if (!(k in remote) || remote[k] === undefined) continue;
      if (JSON.stringify(p[k]) === JSON.stringify(remote[k])) continue;
      // Theme has its own setter so <html> repaints.
      if (k === "theme") p.setTheme(remote[k] as UiPrefs["theme"]);
      else p.setPref(k, remote[k] as never);
    }
    if (blob.collabName && blob.collabName !== useCollab.getState().selfName) {
      useCollab.getState().setSelfName(blob.collabName);
    }
  } finally {
    applying = false;
  }
}

// ── Sync engine ──────────────────────────────────────────────────────────────

let uploadTimer: ReturnType<typeof setTimeout> | null = null;
let inFlight: Promise<void> | null = null;

async function pull(): Promise<void> {
  const s = readStored();
  if (!s) return;
  useAccount.setState({ sync: "syncing" });
  try {
    const remote = await api<{ settings: SettingsBlob | null; updatedAt: number }>("GET", "settings", undefined, s.token);
    if (remote.settings && remote.updatedAt > s.syncedAt && remote.updatedAt >= s.dirtyAt) {
      // Someone (another device) saved newer settings: take them.
      applyRemote(remote.settings);
      patchStored({ syncedAt: remote.updatedAt, dirtyAt: 0 });
    } else if (!remote.settings || s.dirtyAt > remote.updatedAt) {
      // First sync for this account, or local changes the server hasn't seen.
      await push();
      return;
    }
    useAccount.setState({ sync: "synced", lastSync: Date.now() });
  } catch (err) {
    handleSyncError(err);
  }
}

async function push(): Promise<void> {
  const s = readStored();
  if (!s) return;
  const updatedAt = s.dirtyAt || Date.now();
  useAccount.setState({ sync: "syncing" });
  try {
    const r = await api<{ updatedAt: number }>("PUT", "settings", { settings: collectLocal(), updatedAt }, s.token);
    patchStored({ syncedAt: r.updatedAt, dirtyAt: 0 });
    useAccount.setState({ sync: "synced", lastSync: Date.now() });
  } catch (err) {
    if (err instanceof ApiError && err.status === 409 && err.body.settings) {
      // Another device saved something newer in the meantime: it wins.
      applyRemote(err.body.settings as SettingsBlob);
      patchStored({ syncedAt: Number(err.body.updatedAt) || 0, dirtyAt: 0 });
      useAccount.setState({ sync: "synced", lastSync: Date.now() });
      return;
    }
    handleSyncError(err);
  }
}

function handleSyncError(err: unknown) {
  if (err instanceof ApiError && err.status === 401) {
    // Token revoked (password changed elsewhere, account deleted): sign out here.
    writeStored(null);
    useAccount.setState({ user: null, sync: "idle", lastSync: null });
    return;
  }
  useAccount.setState({ sync: err instanceof ApiError && err.status === 0 ? "offline" : "error" });
}

function run(fn: () => Promise<void>): Promise<void> {
  // One request at a time; a second call waits for the first.
  const next = (inFlight ?? Promise.resolve()).then(fn, fn);
  inFlight = next.finally(() => {
    if (inFlight === next) inFlight = null;
  });
  return next;
}

function scheduleUpload() {
  if (uploadTimer) clearTimeout(uploadTimer);
  uploadTimer = setTimeout(() => {
    uploadTimer = null;
    void run(push);
  }, 2000);
}

function signedIn(token: string, user: AccountUser) {
  // A fresh sign-in takes the account's settings if it has any (syncedAt 0
  // means any server copy is newer); a brand-new account gets this device's.
  writeStored({ token, user, syncedAt: 0, dirtyAt: 0 });
  useAccount.setState({ user });
  void run(pull);
}

export const useAccount = create<AccountState>(() => ({
  user: readStored()?.user ?? null,
  sync: "idle",
  lastSync: null,

  register: async (username, password) => {
    const r = await api<{ token: string; user: AccountUser }>("POST", "register", { username, password });
    // New account: this device's settings become the account's.
    writeStored({ token: r.token, user: r.user, syncedAt: 0, dirtyAt: Date.now() });
    useAccount.setState({ user: r.user });
    void run(push);
  },

  login: async (username, password) => {
    const r = await api<{ token: string; user: AccountUser }>("POST", "login", { username, password });
    signedIn(r.token, r.user);
  },

  logout: async () => {
    const s = readStored();
    writeStored(null);
    useAccount.setState({ user: null, sync: "idle", lastSync: null });
    if (s) await api("POST", "logout", {}, s.token).catch(() => {});
  },

  changePassword: async (current, next) => {
    const s = readStored();
    if (!s) throw new Error("Not signed in.");
    await api("POST", "password", { current, next }, s.token);
  },

  deleteAccount: async (password) => {
    const s = readStored();
    if (!s) throw new Error("Not signed in.");
    await api("POST", "delete", { password }, s.token);
    writeStored(null);
    useAccount.setState({ user: null, sync: "idle", lastSync: null });
  },

  syncNow: () => run(pull),
}));

let started = false;

/** Start settings sync. Call once, after prefs have loaded. */
export function initAccountSync(): void {
  if (started) return;
  started = true;

  // Local changes to a synced setting -> mark dirty and upload shortly.
  usePrefs.subscribe((s, prev) => {
    if (applying || !readStored()) return;
    if (SYNCED_PREFS.some((k) => s[k] !== prev[k])) {
      patchStored({ dirtyAt: Date.now() });
      scheduleUpload();
    }
  });
  useCollab.subscribe((s, prev) => {
    if (applying || !readStored() || s.selfName === prev.selfName) return;
    patchStored({ dirtyAt: Date.now() });
    scheduleUpload();
  });

  if (readStored()) void run(pull);

  // Coming back to the app: pick up changes made on another device.
  let lastFocusPull = Date.now();
  window.addEventListener("focus", () => {
    if (!readStored() || Date.now() - lastFocusPull < 30_000) return;
    lastFocusPull = Date.now();
    void run(pull);
  });
}
