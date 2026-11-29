// Optional WeEdit accounts: sign in to keep your editor settings in sync across
// devices (desktop app on any OS + the browser editor).
//
// Deliberately small:
//   * username + password only — no email, so there is nothing to leak or spam,
//     but also no "forgot password" (the UI says so).
//   * passwords are hashed with scrypt (Node built-in) + a per-user salt.
//   * sign-in returns a random bearer token; only its SHA-256 is stored, so a
//     copy of the data file can't be used to log in.
//   * the only thing stored per user is the settings blob the app uploads.
//
// Storage: one JSON file next to usage.json, written atomically.
//
// Endpoints (JSON, token in "Authorization: Bearer <token>"):
//   POST   /api/account/register  {username, password}   -> {token, user}
//   POST   /api/account/login     {username, password}   -> {token, user}
//   POST   /api/account/logout                           -> {ok}
//   GET    /api/account/me                               -> {user}
//   POST   /api/account/password  {current, next}        -> {ok}   (signs out other devices)
//   POST   /api/account/delete    {password}             -> {ok}
//   GET    /api/account/settings                         -> {settings, updatedAt}
//   PUT    /api/account/settings  {settings, updatedAt}  -> {ok, updatedAt}

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const USERNAME_RE = /^[a-z0-9_.-]{3,32}$/;
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;
const MAX_BODY = 64 * 1024;
const MAX_SETTINGS = 48 * 1024;
const SESSION_TTL_MS = 180 * 24 * 60 * 60 * 1000; // 180 days, renewed on use
const MAX_SESSIONS_PER_USER = 20;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

export function createAccounts({ dataDir, sendJson, clientIp }) {
  const file = path.join(dataDir, "accounts.json");

  /** db.users: id -> {id, username, salt, hash, createdAt, settings?, settingsUpdatedAt?}
   *  db.sessions: sha256(token) -> {userId, expires} */
  let db = { users: {}, sessions: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    db = { users: parsed.users || {}, sessions: parsed.sessions || {} };
  } catch {
    /* first run */
  }

  let saveTimer = null;
  function save(now = false) {
    const write = () => {
      saveTimer = null;
      try {
        fs.mkdirSync(dataDir, { recursive: true });
        const tmp = `${file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch (err) {
        console.error("accounts: save failed:", err.message);
      }
    };
    if (now) {
      if (saveTimer) clearTimeout(saveTimer);
      write();
    } else if (!saveTimer) {
      saveTimer = setTimeout(write, 2000);
    }
  }

  // Expired sessions are dropped hourly.
  setInterval(() => {
    const t = Date.now();
    let changed = false;
    for (const [k, s] of Object.entries(db.sessions)) {
      if (s.expires < t || !db.users[s.userId]) {
        delete db.sessions[k];
        changed = true;
      }
    }
    if (changed) save();
  }, 60 * 60 * 1000).unref();

  // ── Brute-force protection: per IP and per username, 10 failures / 15 min.
  const failures = new Map(); // key -> {count, resetAt}
  const FAIL_LIMIT = 10;
  const FAIL_WINDOW = 15 * 60 * 1000;
  function blocked(key) {
    const e = failures.get(key);
    return !!e && e.resetAt > Date.now() && e.count >= FAIL_LIMIT;
  }
  function fail(key) {
    const t = Date.now();
    let e = failures.get(key);
    if (!e || e.resetAt < t) e = { count: 0, resetAt: t + FAIL_WINDOW };
    e.count += 1;
    failures.set(key, e);
  }
  // Sign-ups per IP: 5 an hour.
  const signups = new Map();
  function signupLimited(ip) {
    const t = Date.now();
    let e = signups.get(ip);
    if (!e || e.resetAt < t) e = { count: 0, resetAt: t + 60 * 60 * 1000 };
    e.count += 1;
    signups.set(ip, e);
    return e.count > 5;
  }
  setInterval(() => {
    const t = Date.now();
    for (const m of [failures, signups]) for (const [k, e] of m) if (e.resetAt < t) m.delete(k);
  }, 10 * 60 * 1000).unref();

  const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

  function hashPassword(password, salt) {
    return new Promise((resolve, reject) =>
      crypto.scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }, (err, key) =>
        err ? reject(err) : resolve(key.toString("hex")),
      ),
    );
  }
  async function checkPassword(user, password) {
    const hash = await hashPassword(password, user.salt);
    const a = Buffer.from(hash, "hex");
    const b = Buffer.from(user.hash, "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  // Same cost as a real check, so "no such user" isn't faster than "wrong password".
  const DUMMY_SALT = crypto.randomBytes(16).toString("hex");
  async function burnTime(password) {
    await hashPassword(password, DUMMY_SALT);
  }

  function findByName(username) {
    return Object.values(db.users).find((u) => u.username === username) || null;
  }
  function publicUser(u) {
    return { id: u.id, username: u.username, createdAt: u.createdAt };
  }

  function newSession(userId) {
    const token = crypto.randomBytes(32).toString("base64url");
    db.sessions[sha256(token)] = { userId, expires: Date.now() + SESSION_TTL_MS };
    // Cap sessions per user: drop the oldest-expiring ones.
    const mine = Object.entries(db.sessions)
      .filter(([, s]) => s.userId === userId)
      .sort((x, y) => x[1].expires - y[1].expires);
    while (mine.length > MAX_SESSIONS_PER_USER) delete db.sessions[mine.shift()[0]];
    return token;
  }

  function authed(req) {
    const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(String(req.headers.authorization || ""));
    if (!m) return null;
    const key = sha256(m[1]);
    const s = db.sessions[key];
    if (!s || s.expires < Date.now()) return null;
    const user = db.users[s.userId];
    if (!user) return null;
    // Sliding expiry, but don't rewrite the file on every request.
    if (s.expires - Date.now() < SESSION_TTL_MS - 24 * 60 * 60 * 1000) {
      s.expires = Date.now() + SESSION_TTL_MS;
      save();
    }
    return { user, key };
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let body = "";
      let tooBig = false;
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > MAX_BODY) {
          tooBig = true;
          req.destroy();
        }
      });
      req.on("end", () => {
        if (tooBig) return resolve(null);
        try {
          resolve(body ? JSON.parse(body) : {});
        } catch {
          resolve(null);
        }
      });
      req.on("error", () => resolve(null));
    });
  }

  const validPassword = (p) => typeof p === "string" && p.length >= MIN_PASSWORD && p.length <= MAX_PASSWORD;

  /** Returns true if it handled the request. */
  async function handle(req, res) {
    const url = (req.url || "").split("?")[0];
    if (!url.startsWith("/api/account/")) return false;
    const route = `${req.method} ${url.slice("/api/account/".length)}`;
    const ip = clientIp(req);

    try {
      switch (route) {
        case "POST register": {
          const body = await readBody(req);
          if (!body) return sendJson(res, 400, { error: "Bad request." }), true;
          const username = String(body.username || "").trim().toLowerCase();
          if (!USERNAME_RE.test(username)) {
            return sendJson(res, 400, { error: "Usernames are 3–32 characters: letters, numbers, _ . or -." }), true;
          }
          if (!validPassword(body.password)) {
            return sendJson(res, 400, { error: `Passwords need at least ${MIN_PASSWORD} characters.` }), true;
          }
          if (signupLimited(ip)) return sendJson(res, 429, { error: "Too many new accounts from here. Try again later." }), true;
          if (findByName(username)) return sendJson(res, 409, { error: "That username is taken." }), true;
          const salt = crypto.randomBytes(16).toString("hex");
          const user = {
            id: crypto.randomUUID(),
            username,
            salt,
            hash: await hashPassword(body.password, salt),
            createdAt: Date.now(),
          };
          // Re-check after the (async) hash in case of a simultaneous sign-up.
          if (findByName(username)) return sendJson(res, 409, { error: "That username is taken." }), true;
          db.users[user.id] = user;
          const token = newSession(user.id);
          save(true);
          return sendJson(res, 200, { token, user: publicUser(user) }), true;
        }

        case "POST login": {
          const body = await readBody(req);
          if (!body) return sendJson(res, 400, { error: "Bad request." }), true;
          const username = String(body.username || "").trim().toLowerCase();
          const password = typeof body.password === "string" ? body.password.slice(0, MAX_PASSWORD) : "";
          if (blocked(`ip:${ip}`) || blocked(`u:${username}`)) {
            return sendJson(res, 429, { error: "Too many attempts. Wait 15 minutes and try again." }), true;
          }
          const user = findByName(username);
          const ok = user ? await checkPassword(user, password) : (await burnTime(password), false);
          if (!ok) {
            fail(`ip:${ip}`);
            fail(`u:${username}`);
            return sendJson(res, 401, { error: "Wrong username or password." }), true;
          }
          const token = newSession(user.id);
          save(true);
          return sendJson(res, 200, { token, user: publicUser(user) }), true;
        }

        case "POST logout": {
          const a = authed(req);
          if (a) {
            delete db.sessions[a.key];
            save();
          }
          return sendJson(res, 200, { ok: true }), true;
        }

        case "GET me": {
          const a = authed(req);
          if (!a) return sendJson(res, 401, { error: "Signed out." }), true;
          return sendJson(res, 200, { user: publicUser(a.user) }), true;
        }

        case "POST password": {
          const a = authed(req);
          if (!a) return sendJson(res, 401, { error: "Signed out." }), true;
          const body = await readBody(req);
          if (!body) return sendJson(res, 400, { error: "Bad request." }), true;
          if (blocked(`u:${a.user.username}`)) return sendJson(res, 429, { error: "Too many attempts. Try again later." }), true;
          if (!(await checkPassword(a.user, String(body.current || "")))) {
            fail(`u:${a.user.username}`);
            return sendJson(res, 401, { error: "Your current password is wrong." }), true;
          }
          if (!validPassword(body.next)) {
            return sendJson(res, 400, { error: `Passwords need at least ${MIN_PASSWORD} characters.` }), true;
          }
          a.user.salt = crypto.randomBytes(16).toString("hex");
          a.user.hash = await hashPassword(body.next, a.user.salt);
          // Sign out every other device.
          for (const [k, s] of Object.entries(db.sessions)) if (s.userId === a.user.id && k !== a.key) delete db.sessions[k];
          save(true);
          return sendJson(res, 200, { ok: true }), true;
        }

        case "POST delete": {
          const a = authed(req);
          if (!a) return sendJson(res, 401, { error: "Signed out." }), true;
          const body = await readBody(req);
          if (!body || !(await checkPassword(a.user, String(body.password || "")))) {
            fail(`u:${a.user.username}`);
            return sendJson(res, 401, { error: "Wrong password." }), true;
          }
          for (const [k, s] of Object.entries(db.sessions)) if (s.userId === a.user.id) delete db.sessions[k];
          delete db.users[a.user.id];
          save(true);
          return sendJson(res, 200, { ok: true }), true;
        }

        case "GET settings": {
          const a = authed(req);
          if (!a) return sendJson(res, 401, { error: "Signed out." }), true;
          return sendJson(res, 200, {
            settings: a.user.settings ?? null,
            updatedAt: a.user.settingsUpdatedAt ?? 0,
          }), true;
        }

        case "PUT settings": {
          const a = authed(req);
          if (!a) return sendJson(res, 401, { error: "Signed out." }), true;
          const body = await readBody(req);
          if (!body || typeof body.settings !== "object" || body.settings === null || Array.isArray(body.settings)) {
            return sendJson(res, 400, { error: "Bad request." }), true;
          }
          if (JSON.stringify(body.settings).length > MAX_SETTINGS) {
            return sendJson(res, 413, { error: "Settings too large." }), true;
          }
          // Last writer wins, by the client's own change time; never accept a
          // time far in the future (a wrong clock would otherwise pin it).
          const at = Math.min(Number(body.updatedAt) || Date.now(), Date.now() + 60 * 1000);
          if (at < (a.user.settingsUpdatedAt ?? 0)) {
            return sendJson(res, 409, {
              error: "Newer settings exist.",
              settings: a.user.settings ?? null,
              updatedAt: a.user.settingsUpdatedAt ?? 0,
            }), true;
          }
          a.user.settings = body.settings;
          a.user.settingsUpdatedAt = at;
          save();
          return sendJson(res, 200, { ok: true, updatedAt: at }), true;
        }

        default:
          return sendJson(res, 404, { error: "Not found." }), true;
      }
    } catch (err) {
      console.error("accounts:", err);
      return sendJson(res, 500, { error: "Server error." }), true;
    }
  }

  function stats() {
    return { accounts: Object.keys(db.users).length };
  }

  return { handle, stats };
}
