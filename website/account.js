// WeEdit account page. Talks to the same API as the editor (server/accounts.mjs)
// and stores the session under the same localStorage key the web editor uses,
// so signing in here also signs you in to weditapp.com/editor/.

const API = "https://weedit.minecartchris.cc:8443/api/account";
const STORE_KEY = "weedit.account";

const $ = (id) => document.getElementById(id);

function stored() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    return s && s.token && s.user ? s : null;
  } catch {
    return null;
  }
}
function store(s) {
  if (s) localStorage.setItem(STORE_KEY, JSON.stringify(s));
  else localStorage.removeItem(STORE_KEY);
}

async function api(method, route, body, token) {
  let res;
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
    throw new Error("Can't reach the WeEdit server. Check your connection.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status}).`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function show(el, text) {
  el.textContent = text || "";
  el.hidden = !text;
}

function render() {
  const s = stored();
  $("signed-out").hidden = !!s;
  $("signed-in").hidden = !s;
  if (s) {
    $("who-name").textContent = s.user.username;
    $("who-since").textContent = `Member since ${new Date(s.user.createdAt).toLocaleDateString()}`;
  }
}

// ── Sign in / create account ──
let mode = "login";
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    mode = tab.dataset.mode;
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === tab));
    const reg = mode === "register";
    $("confirm-row").hidden = !reg;
    $("register-hint").hidden = !reg;
    $("password").autocomplete = reg ? "new-password" : "current-password";
    $("auth-submit").textContent = reg ? "Create account" : "Sign in";
    show($("auth-error"), "");
  });
});

$("auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const username = $("username").value.trim();
  const password = $("password").value;
  if (mode === "register" && password !== $("confirm").value) {
    show($("auth-error"), "The passwords don't match.");
    return;
  }
  $("auth-submit").disabled = true;
  try {
    const r = await api("POST", mode === "login" ? "login" : "register", { username, password });
    // syncedAt 0: the web editor will take the account's settings on next load.
    store({ token: r.token, user: r.user, syncedAt: 0, dirtyAt: 0 });
    $("auth-form").reset();
    show($("auth-error"), "");
    render();
  } catch (err) {
    show($("auth-error"), err.message);
  } finally {
    $("auth-submit").disabled = false;
  }
});

// ── Signed in ──
$("logout").addEventListener("click", async () => {
  const s = stored();
  store(null);
  render();
  if (s) await api("POST", "logout", {}, s.token).catch(() => {});
});

$("pw-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const s = stored();
  if (!s) return render();
  const msg = $("pw-msg");
  try {
    await api("POST", "password", { current: $("pw-current").value, next: $("pw-next").value }, s.token);
    $("pw-form").reset();
    msg.classList.remove("error");
    show(msg, "Password changed.");
  } catch (err) {
    msg.classList.add("error");
    show(msg, err.message);
  }
});

$("del-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const s = stored();
  if (!s) return render();
  try {
    await api("POST", "delete", { password: $("del-password").value }, s.token);
    store(null);
    render();
  } catch (err) {
    show($("del-msg"), err.message);
  }
});

// Check the saved session is still valid (password changed elsewhere, etc.).
(async () => {
  render();
  const s = stored();
  if (!s) return;
  try {
    const r = await api("GET", "me", undefined, s.token);
    store({ ...s, user: r.user });
  } catch (err) {
    if (err.status === 401) store(null);
  }
  render();
})();
