"use client";
// Dashboard shell: sign-in, role-aware navigation, hash routing, theme and notifications badge.
// The session token stays in memory only (never in localStorage); the theme choice is the only thing stored.
import { useCallback, useEffect, useState } from "react";
import Overview from "./views/overview";
import Research from "./views/research";
import Discovery from "./views/discovery";
import Directory from "./views/directory";
import Leads from "./views/leads";
import AI from "./views/ai";
import Coverage from "./views/coverage";
import Reports from "./views/reports";
import Scheduler from "./views/scheduler";
import Sources from "./views/sources";
import System from "./views/system";
import Activity from "./views/activity";
import Notifications from "./views/notifications";
import Users from "./views/users";
import Settings from "./views/settings";

const PAGES = [
  ["overview", "Overview", Overview, "viewer"],
  ["research", "Research Center", Research, "viewer"],
  ["discovery", "Autonomous Discovery", Discovery, "viewer"],
  ["directory", "Business Directory", Directory, "viewer"],
  ["leads", "Lead Management", Leads, "viewer"],
  ["ai", "AI Intelligence", AI, "viewer"],
  ["coverage", "Geographic Coverage", Coverage, "viewer"],
  ["reports", "Reports and Analytics", Reports, "viewer"],
  ["scheduler", "Job Scheduler", Scheduler, "viewer"],
  ["sources", "Data Sources", Sources, "viewer"],
  ["system", "System Monitoring", System, "admin"],
  ["activity", "Activity Logs", Activity, "viewer"],
  ["notifications", "Notifications", Notifications, "viewer"],
  ["users", "User Management", Users, "admin"],
  ["settings", "Settings", Settings, "admin"],
];
const rank = { viewer: 0, sales: 1, admin: 2 };

function route() {
  const [name = "overview", ...params] = (typeof location === "undefined" ? "" : location.hash).replace(/^#\/?/, "").split("/");
  return { name: name || "overview", params };
}

export default function Page() {
  const [auth, setAuth] = useState(null),
    [busy, setBusy] = useState(false),
    [message, show] = useState(""),
    [where, setWhere] = useState({ name: "overview", params: [] }),
    [theme, setTheme] = useState("light"),
    [menu, setMenu] = useState(false),
    [unread, setUnread] = useState(0);

  useEffect(() => {
    const saved = localStorage.getItem("satkar-theme");
    const t = saved || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    setTheme(t);
    const onHash = () => { setWhere(route()); setMenu(false); window.scrollTo(0, 0); };
    onHash();
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const signOut = () => { setAuth(null); setUnread(0); };
  const api = useCallback(async (path, body, method, token = auth?.token) => {
    const r = await fetch("/api/" + path, {
      method: method || (body !== undefined && body !== null ? "POST" : "GET"),
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: body !== undefined && body !== null ? JSON.stringify(body) : undefined,
    });
    if (r.status === 401 && path !== "login") signOut();
    if (r.status === 429 && path === "discovery") throw Error("Provider quota or queue limit reached.");
    if (!r.ok) {
      let detail = "";
      try { detail = (await r.json()).message; } catch {}
      throw Error(
        r.status === 401 ? "Check your credentials or sign in again."
          : r.status === 403 ? "Your role does not allow this."
          : r.status === 429 ? "Too many requests. Try again shortly."
          : (Array.isArray(detail) ? detail.join(", ") : detail) || "Request failed (" + r.status + "). Check fields and refresh.",
      );
    }
    return r.json();
  }, [auth?.token]);
  const download = useCallback(async (path, name) => {
    setBusy(true);
    show("");
    try {
      const r = await fetch("/api/" + path, { headers: { Authorization: "Bearer " + auth.token } });
      if (!r.ok) throw Error("Export failed (" + r.status + ").");
      const url = URL.createObjectURL(await r.blob());
      const a = Object.assign(document.createElement("a"), { href: url, download: name });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      show(e.message);
    } finally {
      setBusy(false);
    }
  }, [auth?.token]);
  const run = useCallback(async (fn) => {
    setBusy(true);
    show("");
    try {
      await fn();
    } catch (e) {
      show(e.message);
    } finally {
      setBusy(false);
    }
  }, []);
  const refreshBadge = useCallback(() => {
    if (auth) api("notifications").then((n) => setUnread(n.unread), () => {});
  }, [auth, api]);
  useEffect(() => {
    refreshBadge();
    if (!auth) return;
    const t = setInterval(refreshBadge, 60000);
    return () => clearInterval(t);
  }, [auth, refreshBadge]);

  if (!auth)
    return (
      <main className="login">
        <section className="card">
          <small>SATKAR AI</small>
          <h1>Sign in</h1>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const data = Object.fromEntries(new FormData(e.currentTarget));
              run(async () => setAuth(await api("login", data, "POST", "")));
            }}
          >
            <input name="email" type="email" placeholder="Work email" autoComplete="username" required />
            <input name="password" type="password" placeholder="Password" autoComplete="current-password" required />
            <button disabled={busy}>Sign in</button>
          </form>
          <p role="status">{busy ? "Signing in…" : message}</p>
        </section>
      </main>
    );

  const allowed = PAGES.filter((p) => rank[auth.role] >= rank[p[3]]);
  const page = allowed.find((p) => p[0] === where.name);
  const ctx = {
    api, run, busy, download, refreshBadge, role: auth.role, email: auth.email,
    edit: auth.role !== "viewer", admin: auth.role === "admin",
  };
  const View = page?.[2];
  return (
    <div className={"shell" + (menu ? " menu-open" : "")}>
      <aside>
        <div className="brand">Satkar <i>AI</i></div>
        <nav aria-label="Main">
          {allowed.map(([key, label]) => (
            <a key={key} href={"#/" + key} aria-current={where.name === key ? "page" : undefined}>
              {label}
              {key === "notifications" && unread > 0 && <span className="count">{unread}</span>}
            </a>
          ))}
        </nav>
      </aside>
      <div className="main">
        <header className="top">
          <button className="ghost menu" aria-label="Menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>☰</button>
          <span className="who">{auth.email} · {auth.role}</span>
          <a className="bell" href="#/notifications" aria-label={unread + " unread notifications"}>🔔{unread > 0 && <span className="count">{unread}</span>}</a>
          <button className="ghost" aria-label="Toggle dark mode" onClick={() => { const t = theme === "dark" ? "light" : "dark"; setTheme(t); localStorage.setItem("satkar-theme", t); }}>
            {theme === "dark" ? "Light" : "Dark"} mode
          </button>
          <button className="ghost" disabled={busy} onClick={() => run(async () => { try { await api("logout", {}); } finally { signOut(); } })}>Sign out</button>
        </header>
        <main>
          {View ? <View key={where.name + where.params.join("/")} ctx={ctx} params={where.params} /> : (
            <div className="state empty">
              <h1>Page not available</h1>
              <p>This page does not exist or your role cannot open it. <a href="#/overview">Go to the overview</a>.</p>
            </div>
          )}
          <p role="status" className="toast">{busy ? "Working…" : message}</p>
          <footer className="attribution">
            Map data ©{" "}
            <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap contributors</a>,{" "}
            <a href="https://opendatacommons.org/licenses/odbl/1-0/" target="_blank" rel="noreferrer">ODbL 1.0</a>, via Geofabrik.
          </footer>
        </main>
      </div>
    </div>
  );
}
