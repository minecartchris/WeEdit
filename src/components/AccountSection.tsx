import { Cloud, CloudOff, Loader2, LogOut, RefreshCw, UserRound } from "lucide-react";
import { useState } from "react";
import { useAccount } from "@/lib/account";

// Settings > Account: optional sign-in that keeps editor settings in sync
// across devices. No email — so no password reset; the copy says so plainly.

export function AccountSection() {
  const user = useAccount((s) => s.user);
  return (
    <section className="flex flex-col gap-3">
      <div>
        <h3 className="text-sm font-semibold text-we-ink">Account</h3>
        <p className="text-xs text-we-muted mt-0.5">
          Optional. Sign in to keep your settings (theme, shortcuts, notifications, layout and more) the same on every
          computer and in the browser editor. Projects and media are never uploaded.
        </p>
      </div>
      {user ? <SignedIn /> : <SignInForm />}
    </section>
  );
}

function SignInForm() {
  const login = useAccount((s) => s.login);
  const register = useAccount((s) => s.register);
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (mode === "register" && password !== confirm) {
      setError("The passwords don't match.");
      return;
    }
    setBusy(true);
    try {
      if (mode === "login") await login(username, password);
      else await register(username, password);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="rounded-lg border border-we-border p-3 flex flex-col gap-2.5">
      <div className="flex gap-1 text-xs">
        {(["login", "register"] as const).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => {
              setMode(m);
              setError(null);
            }}
            className={[
              "px-2.5 py-1 rounded",
              mode === m ? "bg-we-teal/15 text-we-teal font-medium" : "text-we-muted hover:text-we-ink",
            ].join(" ")}
          >
            {m === "login" ? "Sign in" : "Create account"}
          </button>
        ))}
      </div>
      <input
        className="we-input text-sm"
        placeholder="Username"
        autoComplete="username"
        value={username}
        onChange={(e) => setUsername(e.target.value)}
        onKeyDown={(e) => e.stopPropagation()}
      />
      <input
        className="we-input text-sm"
        type="password"
        placeholder="Password"
        autoComplete={mode === "login" ? "current-password" : "new-password"}
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        onKeyDown={(e) => e.stopPropagation()}
      />
      {mode === "register" && (
        <>
          <input
            className="we-input text-sm"
            type="password"
            placeholder="Confirm password"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
          />
          <p className="text-[11px] text-we-muted">
            Usernames are 3–32 letters, numbers, _ . or -. Passwords need 8+ characters. There's no email on the
            account, so keep your password somewhere safe — it can't be reset.
          </p>
        </>
      )}
      {error && <p className="text-xs text-red-600">{error}</p>}
      <div>
        <button type="submit" disabled={busy || !username || !password} className="we-btn-primary text-sm disabled:opacity-50">
          {busy && <Loader2 className="w-4 h-4 animate-spin" />}
          {mode === "login" ? "Sign in" : "Create account"}
        </button>
      </div>
    </form>
  );
}

function SignedIn() {
  const user = useAccount((s) => s.user)!;
  const sync = useAccount((s) => s.sync);
  const lastSync = useAccount((s) => s.lastSync);
  const syncNow = useAccount((s) => s.syncNow);
  const logout = useAccount((s) => s.logout);
  const [panel, setPanel] = useState<null | "password" | "delete">(null);

  const status =
    sync === "syncing"
      ? "Syncing…"
      : sync === "offline"
        ? "Offline — changes will sync when you're back online"
        : sync === "error"
          ? "Couldn't sync — try again"
          : lastSync
            ? `Settings synced ${new Date(lastSync).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
            : "Settings sync on";

  return (
    <div className="rounded-lg border border-we-border p-3 flex flex-col gap-3">
      <div className="flex items-center gap-3">
        <div className="w-9 h-9 rounded-full bg-we-teal/15 grid place-items-center shrink-0">
          <UserRound className="w-5 h-5 text-we-teal" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm text-we-ink font-medium truncate">{user.username}</div>
          <div className="text-[11px] text-we-muted flex items-center gap-1">
            {sync === "offline" || sync === "error" ? <CloudOff className="w-3 h-3" /> : <Cloud className="w-3 h-3" />}
            {status}
          </div>
        </div>
        <button onClick={() => void syncNow()} className="we-btn text-xs py-1" title="Sync now">
          <RefreshCw className={sync === "syncing" ? "w-3.5 h-3.5 animate-spin" : "w-3.5 h-3.5"} />
        </button>
        <button onClick={() => void logout()} className="we-btn text-xs py-1">
          <LogOut className="w-3.5 h-3.5" />
          Sign out
        </button>
      </div>
      <div className="flex gap-3 text-xs">
        <button onClick={() => setPanel(panel === "password" ? null : "password")} className="text-we-muted hover:text-we-ink">
          Change password
        </button>
        <button onClick={() => setPanel(panel === "delete" ? null : "delete")} className="text-we-muted hover:text-red-600">
          Delete account
        </button>
      </div>
      {panel === "password" && <ChangePassword onDone={() => setPanel(null)} />}
      {panel === "delete" && <DeleteAccount />}
    </div>
  );
}

function ChangePassword({ onDone }: { onDone: () => void }) {
  const changePassword = useAccount((s) => s.changePassword);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await changePassword(current, next);
      setDone(true);
      setTimeout(onDone, 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-2 border-t border-we-border pt-3">
      <input className="we-input text-sm" type="password" placeholder="Current password" autoComplete="current-password"
        value={current} onChange={(e) => setCurrent(e.target.value)} onKeyDown={(e) => e.stopPropagation()} />
      <input className="we-input text-sm" type="password" placeholder="New password (8+ characters)" autoComplete="new-password"
        value={next} onChange={(e) => setNext(e.target.value)} onKeyDown={(e) => e.stopPropagation()} />
      <p className="text-[11px] text-we-muted">Your other devices will be signed out.</p>
      {error && <p className="text-xs text-red-600">{error}</p>}
      {done && <p className="text-xs text-we-teal">Password changed.</p>}
      <div>
        <button type="submit" disabled={busy || !current || !next} className="we-btn text-sm disabled:opacity-50">
          Change password
        </button>
      </div>
    </form>
  );
}

function DeleteAccount() {
  const deleteAccount = useAccount((s) => s.deleteAccount);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await deleteAccount(password);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-2 border-t border-we-border pt-3">
      <p className="text-xs text-we-ink">
        This permanently deletes your account and the settings saved with it. Your settings on this computer stay as
        they are. This can't be undone.
      </p>
      <input className="we-input text-sm" type="password" placeholder="Password" autoComplete="current-password"
        value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={(e) => e.stopPropagation()} />
      {error && <p className="text-xs text-red-600">{error}</p>}
      <div>
        <button type="submit" disabled={busy || !password}
          className="we-btn text-sm text-red-600 border-red-300 hover:bg-red-50 disabled:opacity-50">
          Delete my account
        </button>
      </div>
    </form>
  );
}
