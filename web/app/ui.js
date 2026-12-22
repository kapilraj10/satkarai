"use client";
// Shared dashboard building blocks: data loading, states, tables, pagination and formatting.
import { useCallback, useEffect, useMemo, useState } from "react";

export const PROVINCE_ORDER = ["Koshi Pradesh", "Madhesh Pradesh", "Bagmati Pradesh", "Gandaki Pradesh", "Lumbini Pradesh", "Karnali Pradesh", "Sudurpashchim Pradesh"];
export const LODGING = ["Hotel", "Resort", "Guesthouse", "Homestay", "Lodge"];
export const CATEGORIES = [...LODGING, "Restaurant", "Cafe"];

// null / undefined mean "could not be measured" and are never shown as zero.
export function NA() {
  return <span className="na" title="This value could not be measured">Unavailable</span>;
}
export const num = (v, digits = 0) => (v === null || v === undefined || Number.isNaN(Number(v)) ? <NA /> : Number(v).toLocaleString(undefined, { maximumFractionDigits: digits }));
export const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "—");
export const when = (d) => (d ? new Date(d).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—");
export function bytes(v) {
  if (v === null || v === undefined) return <NA />;
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0, n = Number(v);
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0) + " " + u[i];
}
export const usd = (v) => (v === null || v === undefined ? <NA /> : "$" + Number(v).toFixed(Number(v) < 1 ? 4 : 2));

// Loads data and exposes loading / error / reload. `key` changes trigger a reload.
export function useLoad(fn, key = []) {
  const [state, set] = useState({ data: undefined, error: "", loading: true });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    set((s) => ({ ...s, loading: true, error: "" }));
    fn().then(
      (data) => alive && set({ data, error: "", loading: false }),
      (e) => alive && set((s) => ({ data: s.data, error: e.message, loading: false })),
    );
    return () => { alive = false; };
  }, [...key, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}
// Polls while `active` is true.
export function usePoll(reload, active, ms = 5000) {
  useEffect(() => {
    if (!active) return;
    const t = setInterval(reload, ms);
    return () => clearInterval(t);
  }, [active, reload, ms]);
}

export function State({ loading, error, empty, children, onRetry }) {
  if (error)
    return (
      <div className="state error" role="alert">
        <b>Could not load this section.</b> {error} {onRetry && <button className="ghost" onClick={onRetry}>Retry</button>}
      </div>
    );
  if (loading && !children) return <div className="state" aria-busy="true"><span className="spinner" /> Loading…</div>;
  if (empty) return <div className="state empty">{empty}</div>;
  return children;
}

export function Head({ eyebrow, title, children, actions }) {
  return (
    <div className="pagehead">
      <div>
        <small>{eyebrow}</small>
        <h1>{title}</h1>
        {children && <p>{children}</p>}
      </div>
      {actions && <div className="actions">{actions}</div>}
    </div>
  );
}
export function Stat({ label, value, hint, tone }) {
  return (
    <div className={"stat " + (tone || "")}>
      <span>{label}</span>
      <b>{value}</b>
      {hint && <em>{hint}</em>}
    </div>
  );
}
export function Badge({ children, tone }) {
  return <span className={"badge " + (tone || String(children).toLowerCase().replace(/[^a-z]+/g, "-"))}>{children}</span>;
}
export function Card({ title, children, actions, className }) {
  return (
    <section className={"card " + (className || "")}>
      {(title || actions) && (
        <div className="cardhead">
          {title && <h2>{title}</h2>}
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

// Client-side searchable, paginated table for lists that are already bounded.
export function Table({ columns, rows, empty = "Nothing to show.", search = true, size = 25, rowKey = (r, i) => r.id ?? i, label }) {
  const [q, setQ] = useState(""), [page, setPage] = useState(1);
  const filtered = useMemo(() => {
    if (!q) return rows;
    const needle = q.toLowerCase();
    return rows.filter((r) => columns.some((c) => String(c.text ? c.text(r) : r[c.key] ?? "").toLowerCase().includes(needle)));
  }, [rows, q, columns]);
  const pages = Math.max(1, Math.ceil(filtered.length / size));
  const shown = filtered.slice((Math.min(page, pages) - 1) * size, Math.min(page, pages) * size);
  return (
    <div className="tablewrap">
      {search && rows.length > 5 && (
        <input className="tablesearch" type="search" placeholder="Search this table" aria-label={"Search " + (label || "table")} value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
      )}
      <div className="scroll">
        <table>
          <thead><tr>{columns.map((c) => <th key={c.key || c.label}>{c.label}</th>)}</tr></thead>
          <tbody>
            {shown.map((r, i) => (
              <tr key={rowKey(r, i)}>{columns.map((c) => <td key={c.key || c.label} data-label={c.label}>{c.render ? c.render(r) : r[c.key] ?? "—"}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
      {!filtered.length && <div className="state empty">{q ? "No rows match your search." : empty}</div>}
      {filtered.length > size && <Pager page={Math.min(page, pages)} total={filtered.length} size={size} onPage={setPage} />}
    </div>
  );
}
export function Pager({ page, total, size, onPage }) {
  const pages = Math.max(1, Math.ceil(total / size));
  return (
    <div className="pager">
      <button className="ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>Previous</button>
      <span>page {page} of {pages} · {Number(total).toLocaleString()} rows</span>
      <button className="ghost" disabled={page >= pages} onClick={() => onPage(page + 1)}>Next</button>
    </div>
  );
}
export function Field({ label, children, hint }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <em>{hint}</em>}
    </label>
  );
}
export function Confirm({ label, onConfirm, tone = "danger", disabled, question }) {
  return (
    <button className={tone} disabled={disabled} onClick={() => (!question || window.confirm(question)) && onConfirm()}>
      {label}
    </button>
  );
}
export const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== "" && v !== undefined && v !== null)).toString();
