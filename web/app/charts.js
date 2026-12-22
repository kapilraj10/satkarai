"use client";
// Lightweight SVG charts for the monitoring page (no chart library). Series colours come from the
// validated categorical slots --s1..--s4 (fixed order, never cycled). Every chart has a hover tooltip,
// a legend for two or more series, end labels, and a table view (relief for low-contrast slots).
import { useEffect, useMemo, useRef, useState } from "react";

const H = 190;

// Measured width of the chart container; null until measured, so nothing is drawn at a guessed size.
function useWidth(ref) {
  const [w, setW] = useState(null);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(240, Math.round(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}
function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
export function timeLabel(t, range, withDate = false) {
  const d = new Date(t);
  if (range === "7d" || range === "30d") return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + (withDate ? " " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "");
  return (withDate ? d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " " : "") + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/**
 * history: { range, from, to, bucket_seconds, points: [{t, v: {key: [avg, max]}}] }
 * series: [{ key, label, slot (1-4) }]; format: value → string; yMax: fixed ceiling (e.g. 100 for %).
 */
export function LineChart({ history, series, format = (v) => String(v), yMax, title, empty = "No samples in this range yet." }) {
  const wrap = useRef(null);
  const width = useWidth(wrap);
  const [hover, setHover] = useState(null);
  const [table, setTable] = useState(false);
  const range = history?.range;
  const pts = useMemo(() => (history?.points || []).map((p) => ({ t: Date.parse(p.t), v: p.v })), [history]);
  const shown = series.filter((s) => pts.some((p) => p.v[s.key]));
  if (!history || width === null) return <figure className="chart" ref={wrap}><div className="chart-empty">Loading…</div></figure>;
  const from = Date.parse(history.from), to = Date.parse(history.to);
  // Gaps: a missing sample (collector stopped) breaks the line instead of being drawn as a slope.
  const diffs = pts.slice(1).map((p, i) => p.t - pts[i].t).sort((a, b) => a - b);
  const step = history.bucket_seconds ? history.bucket_seconds * 1000 : diffs[Math.floor(diffs.length / 2)] || 30000;
  const maxV = Math.max(0, ...pts.flatMap((p) => shown.map((s) => p.v[s.key]?.[0] ?? 0)));
  const top = yMax ?? niceMax(maxV * 1.1);
  // Narrow screens drop the end labels (legend and tooltip still name every series).
  const narrow = width < 420;
  const M = { top: 12, right: narrow ? 12 : 128, bottom: 24, left: 68 };
  const iw = width - M.left - M.right, ih = H - M.top - M.bottom;
  const x = (t) => M.left + ((t - from) / (to - from)) * iw;
  const y = (v) => M.top + ih - (Math.min(v, top) / top) * ih;
  // Segments break at gaps; a segment of one sample is drawn as a dot so it stays visible.
  const paths = shown.map((s) => {
    const segs = [];
    let prev = null;
    for (const p of pts) {
      const v = p.v[s.key];
      if (!v) { prev = null; continue; }
      if (prev === null || p.t - prev > step * 2.5) segs.push([]);
      segs[segs.length - 1].push([x(p.t), y(v[0])]);
      prev = p.t;
    }
    const d = segs.filter((g) => g.length > 1).map((g) => g.map(([a, b], i) => (i ? "L" : "M") + a.toFixed(1) + "," + b.toFixed(1)).join("")).join("");
    return { s, d, singles: segs.filter((g) => g.length === 1).map((g) => g[0]) };
  });
  // End labels, pushed apart so they never overlap.
  const ends = shown.map((s) => {
    const last = [...pts].reverse().find((p) => p.v[s.key]);
    return last ? { s, y: y(last.v[s.key][0]), v: last.v[s.key][0] } : null;
  }).filter(Boolean).sort((a, b) => a.y - b.y);
  // Push labels apart downward, then back up so the last one stays inside the plot.
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 13) ends[i].y = ends[i - 1].y + 13;
  const floor = M.top + ih - 2;
  for (let i = ends.length - 1; i >= 0; i--) {
    const limit = i === ends.length - 1 ? floor : ends[i + 1].y - 13;
    if (ends[i].y > limit) ends[i].y = limit;
  }
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * top);
  const xt = [0, 0.25, 0.5, 0.75, 1].map((f) => from + f * (to - from));
  const onMove = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const t = from + ((e.clientX - r.left - M.left) / iw) * (to - from);
    let best = null;
    for (const p of pts) if (shown.some((s) => p.v[s.key]) && (!best || Math.abs(p.t - t) < Math.abs(best.t - t))) best = p;
    // Snap to the nearest sample within 40 px (or three intervals, whichever is wider).
    const tolerance = Math.max(step * 3, (40 / iw) * (to - from));
    setHover(best && Math.abs(best.t - t) < tolerance ? best : null);
  };
  const peak = !!history.bucket_seconds;
  return (
    <figure className="chart" ref={wrap}>
      <figcaption>
        {title && <b>{title}</b>}
        {shown.length > 1 && (
          <span className="legend">{shown.map((s) => <span key={s.key}><i className={"sw s" + s.slot} />{s.label}</span>)}</span>
        )}
        <button type="button" className="ghost mini" onClick={() => setTable(!table)} aria-pressed={table}>{table ? "Chart" : "Table"}</button>
      </figcaption>
      {!shown.length ? <div className="chart-empty">{empty}</div> : table ? (
        <div className="chart-table">
          <table>
            <thead><tr><th>Time</th>{shown.map((s) => <th key={s.key}>{s.label}{peak && " (avg / peak)"}</th>)}</tr></thead>
            <tbody>{[...pts].reverse().map((p) => (
              <tr key={p.t}><td>{timeLabel(p.t, range, true)}</td>{shown.map((s) => <td key={s.key}>{p.v[s.key] ? format(p.v[s.key][0]) + (peak ? " / " + format(p.v[s.key][1]) : "") : "Unavailable"}</td>)}</tr>
            ))}</tbody>
          </table>
        </div>
      ) : (
        <div className="chart-plot">
          <svg width={width} height={H} role="img" aria-label={(title || "Chart") + ": " + shown.map((s) => s.label).join(", ")}
            onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
            {ticks.map((v, i) => (
              <g key={i}>
                <line x1={M.left} x2={M.left + iw} y1={y(v)} y2={y(v)} className={i ? "grid" : "axis"} />
                <text x={M.left - 6} y={y(v) + 4} textAnchor="end" className="tick">{format(v)}</text>
              </g>
            ))}
            {xt.map((t, i) => <text key={i} x={x(t)} y={H - 6} textAnchor={i === 0 ? "start" : i === 4 ? "end" : "middle"} className="tick">{timeLabel(t, range)}</text>)}
            {paths.map(({ s, d, singles }) => (
              <g key={s.key}>
                {d && <path d={d} className={"line s" + s.slot} />}
                {singles.map(([a, b], i) => <circle key={i} cx={a} cy={b} r="3" className={"dot s" + s.slot} />)}
              </g>
            ))}
            {!narrow && ends.map((e) => (
              <text key={e.s.key} x={M.left + iw + 6} y={e.y + 4} className="endlabel">{shown.length > 1 ? e.s.label + " " : ""}{format(e.v)}</text>
            ))}
            {hover && (
              <g>
                <line x1={x(hover.t)} x2={x(hover.t)} y1={M.top} y2={M.top + ih} className="cross" />
                {shown.map((s) => hover.v[s.key] && <circle key={s.key} cx={x(hover.t)} cy={y(hover.v[s.key][0])} r="4" className={"dot s" + s.slot} />)}
              </g>
            )}
          </svg>
          {hover && (
            <div className="tip" style={{ left: Math.min(x(hover.t) + 12, width - 190), top: 8 }}>
              <b>{timeLabel(hover.t, range, true)}</b>
              {shown.map((s) => (
                <div key={s.key}><i className={"sw s" + s.slot} />{s.label}: {hover.v[s.key] ? format(hover.v[s.key][0]) + (peak && hover.v[s.key][1] !== hover.v[s.key][0] ? ` (peak ${format(hover.v[s.key][1])})` : "") : "Unavailable"}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </figure>
  );
}

// Horizontal meter for one utilization value (0–100). null renders as Unavailable, not as an empty bar.
export function Meter({ label, pct, detail, warnAt }) {
  const unavailable = pct === null || pct === undefined;
  const warn = !unavailable && warnAt !== undefined && pct >= warnAt;
  return (
    <div className="gauge" title={unavailable ? "Unavailable" : pct + "%"}>
      <div className="gauge-head"><span>{label}</span><b>{unavailable ? <span className="na">Unavailable</span> : Math.round(pct) + "%"}{warn && <span className="badge warn"> ▲ High</span>}</b></div>
      <div className="gauge-track" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={unavailable ? undefined : pct}>
        {!unavailable && <div className="gauge-fill" style={{ width: Math.max(0, Math.min(100, pct)) + "%" }} />}
      </div>
      {detail && <em className="sub">{detail}</em>}
    </div>
  );
}
