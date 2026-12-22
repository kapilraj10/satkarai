"use client";
import { useEffect, useState } from "react";
import { LineChart, Meter } from "../charts";
import { Badge, Card, Head, NA, Pager, State, Table, bytes, num, qs, usd, usePoll, useLoad, when } from "../ui";

// String formatters for chart axes and tooltips (null never reaches them: missing points are gaps).
const pct = (v) => Math.round(v) + "%";
const ms = (v) => (v >= 100 ? Math.round(v) : Math.round(v * 10) / 10) + " ms";
function rate(v) {
  const u = ["B/s", "KiB/s", "MiB/s", "GiB/s"];
  let i = 0, n = Number(v);
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)) + " " + u[i];
}
function duration(s) {
  if (s === null || s === undefined) return <NA />;
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}
const since = (iso) => (iso ? duration(Math.round((Date.now() - Date.parse(iso)) / 1000)) : <NA />);
const show = (v, f) => (v === null || v === undefined ? <NA /> : f(v));
const RANGES = [["1h", "1 hour"], ["24h", "24 hours"], ["7d", "7 days"], ["30d", "30 days"]];
const SEVERITY = { critical: ["bad", "▲ Critical"], warning: ["warn", "● Warning"] };

function Sev({ s }) {
  const [tone, label] = SEVERITY[s] || ["muted", s];
  return <Badge tone={tone}>{label}</Badge>;
}
function Kpi({ label, value, hint, tone }) {
  return <div className={"stat " + (tone || "")}><span>{label}</span><b>{value}</b>{hint && <em>{hint}</em>}</div>;
}
const tone = (v, warn, bad, invert) => (v === null || v === undefined ? "" : (invert ? v <= bad : v >= bad) ? "bad" : (invert ? v <= warn : v >= warn) ? "warn" : "good");

function Rules({ ctx, rules, reload }) {
  const [edit, setEdit] = useState({});
  // Pending edits stay visible until the saved rules come back from the server.
  useEffect(() => setEdit({}), [rules]);
  const save = (r) => ctx.run(async () => {
    const e = edit[r.key] || {};
    const body = {};
    if (e.enabled !== undefined) body.enabled = e.enabled;
    if (e.threshold !== undefined && r.threshold !== null) body.threshold = Number(e.threshold);
    if (e.duration !== undefined) body.duration_seconds = Number(e.duration);
    await ctx.api("monitoring/rules/" + r.key, body, "PATCH");
    reload();
  });
  const set = (key, k, v) => setEdit({ ...edit, [key]: { ...(edit[key] || {}), [k]: v } });
  return (
    <Table search={false} rows={rules} rowKey={(r) => r.key} columns={[
      { label: "Alert", render: (r) => <><b>{r.label}</b><div className="sub">{r.description}</div></> },
      { label: "Severity", render: (r) => <Sev s={r.severity} /> },
      { label: "On", render: (r) => <input type="checkbox" aria-label={"Enable " + r.label} checked={edit[r.key]?.enabled ?? r.enabled} onChange={(e) => set(r.key, "enabled", e.target.checked)} /> },
      { label: "Threshold", render: (r) => r.threshold === null ? <span className="sub">State-based</span> : (
        <span className="inline"><input type="number" className="narrow" aria-label={r.label + " threshold"} value={edit[r.key]?.threshold ?? r.threshold} onChange={(e) => set(r.key, "threshold", e.target.value)} /> {r.unit}</span>) },
      { label: "For (seconds)", render: (r) => <input type="number" className="narrow" aria-label={r.label + " duration"} min="0" value={edit[r.key]?.duration ?? r.duration_seconds} onChange={(e) => set(r.key, "duration", e.target.value)} /> },
      { label: "", render: (r) => <button className="ghost" disabled={!edit[r.key] || ctx.busy} onClick={() => save(r)}>Save</button> },
    ]} />
  );
}

function AlertHistory({ ctx }) {
  const [status, setStatus] = useState("all"), [page, setPage] = useState(1);
  const d = useLoad(() => ctx.api("monitoring/alerts?" + qs({ status, page, size: 20 })), [status, page]);
  usePoll(d.reload, true, 30000);
  return (
    <Card title="Alert history" actions={<button className="ghost" onClick={() => ctx.download("monitoring/alerts?" + qs({ status, format: "csv" }), "alerts.csv")}>Export CSV</button>}>
      <div className="tabs">{["all", "open", "resolved"].map((s) => <button key={s} aria-pressed={status === s} onClick={() => { setStatus(s); setPage(1); }}>{s[0].toUpperCase() + s.slice(1)}</button>)}</div>
      <State loading={d.loading} error={d.error} onRetry={d.reload}>
        {d.data && (
          <>
            <Table search={false} rows={d.data.rows} size={20} empty="No alerts recorded." columns={[
              { label: "Started", render: (a) => when(a.started_at) },
              { label: "Severity", render: (a) => <Sev s={a.severity} /> },
              { label: "Alert", render: (a) => <><b>{a.message}</b><div className="sub">{a.rule} · {a.subject}</div></> },
              { label: "Status", render: (a) => a.resolved_at ? <Badge tone="good">✓ Resolved {when(a.resolved_at)}</Badge> : <Badge tone="bad">Open</Badge> },
              { label: "Email", render: (a) => <span className="sub">{a.email}</span> },
            ]} />
            {d.data.total > 20 && <Pager page={page} total={d.data.total} size={20} onPage={setPage} />}
          </>
        )}
      </State>
    </Card>
  );
}

export default function System({ ctx }) {
  const [range, setRange] = useState("1h");
  const o = useLoad(() => ctx.api("monitoring/overview"));
  const h = useLoad(() => ctx.api("monitoring/history?range=" + range), [range]);
  usePoll(o.reload, true, 15000);
  usePoll(h.reload, true, range === "1h" ? 30000 : 300000);
  const data = o.data;
  const m = data?.latest?.metrics || {}, d = data?.latest?.detail || {};
  const server = d.server || {}, mem = d.memory || {}, app = data?.app;
  const containers = d.containers;
  const healthy = containers ? containers.filter((c) => c.state === "running" && c.health !== "unhealthy").length : null;
  const age = data?.latest ? Math.round((Date.now() - Date.parse(data.latest.at)) / 1000) : null;
  const hist = h.data && h.data.range === range ? h.data : null;
  return (
    <>
      <Head eyebrow="SATKAR AI / SYSTEM MONITORING" title="System Monitoring"
        actions={
          <div className="tabs" role="group" aria-label="History range">
            {RANGES.map(([k, label]) => <button key={k} aria-pressed={range === k} onClick={() => setRange(k)}>{label}</button>)}
            <button className="ghost" onClick={() => { o.reload(); h.reload(); }}>Refresh</button>
          </div>
        }>
        Host and container metrics from the read-only collector, sampled every {data?.collector?.interval_seconds ?? 30} s. “Unavailable” means the
        value could not be measured here; it is never shown as zero.
      </Head>
      <State loading={o.loading} error={o.error} onRetry={o.reload}>
        {data && (
          <>
            <div className="collector">
              {data.collector.online ? <Badge tone="good">✓ Collector online</Badge> : <Badge tone="bad">✕ Collector offline</Badge>}
              <span className="sub">
                {data.latest ? <>Last sample {when(data.latest.at)} ({age} s ago) · {d.scope === "host" ? "host-level metrics" : "container view only: host /proc is not mounted"}</> : "No sample recorded yet. Start the monitor service (see DEPLOYMENT.md)."}
                {data.collector.detail?.rss_bytes ? <> · collector memory {bytes(data.collector.detail.rss_bytes)}, last cycle {data.collector.detail.last_cycle_ms} ms</> : null}
              </span>
            </div>

            {data.open_alerts.length > 0 && (
              <div className="alerts" role="alert">
                {data.open_alerts.map((a) => (
                  <div key={a.id} className={"alertrow " + a.severity}><Sev s={a.severity} /> <b>{a.message}</b> <span className="sub">since {when(a.started_at)}</span></div>
                ))}
              </div>
            )}

            <div className="stats">
              <Kpi label="CPU" value={show(m.cpu_pct, pct)} tone={tone(m.cpu_pct, 70, 90)} hint={<>Load {num(m.load1, 2)} · {num(server.cores_logical)} logical cores</>} />
              <Kpi label="RAM used" value={show(m.mem_used_pct, pct)} tone={tone(m.mem_available_pct, 20, 10, true)} hint={<>{bytes(mem.available_bytes)} available of {bytes(mem.total_bytes)}</>} />
              <Kpi label="Disk used (fullest)" value={show(m.disk_used_pct, pct)} tone={tone(m.disk_used_pct, 75, 85)} hint={<>Read {show(m.disk_read_bps, rate)} · write {show(m.disk_write_bps, rate)}</>} />
              <Kpi label="Network" value={<>↓ {show(m.net_rx_bps, rate)}</>} hint={<>↑ {show(m.net_tx_bps, rate)} · errors {show(m.net_err_pct, (v) => v + "%")}</>} />
              <Kpi label="API latency" value={show(m.api_ms, ms)} tone={m.api_ms === null || m.api_ms === undefined ? "" : tone(m.api_ms, 500, 1500)} hint={<>p95 {show(app?.api_requests?.p95_ms, ms)} over {app?.api_requests?.count ?? 0} requests</>} />
              <Kpi label="Containers healthy" value={healthy === null ? <NA /> : `${healthy} / ${containers.length}`} tone={healthy === null ? "" : healthy === containers.length ? "good" : "bad"} hint={d.container_error ? "Docker metrics unavailable" : "Satkar AI Compose project only"} />
            </div>

            <div className="grid2">
              <Card title="Server">
                <dl className="facts">
                  <dt>Hostname</dt><dd>{show(server.hostname, String)}</dd>
                  <dt>Operating system</dt><dd>{show(server.os, String)}</dd>
                  <dt>Kernel</dt><dd>{show(server.kernel, String)}</dd>
                  <dt>CPU model</dt><dd>{show(server.cpu_model, String)}</dd>
                  <dt>Cores (physical / logical)</dt><dd>{num(server.cores_physical)} / {num(server.cores_logical)}</dd>
                  <dt>Architecture</dt><dd>{show(server.arch, String)}</dd>
                  <dt>Uptime</dt><dd>{duration(server.uptime_seconds)}</dd>
                  <dt>Last restart</dt><dd>{server.boot_time ? when(server.boot_time) : <NA />}</dd>
                  <dt>Load average (1 / 5 / 15 min)</dt><dd>{num(m.load1, 2)} / {num(m.load5, 2)} / {num(m.load15, 2)}</dd>
                </dl>
              </Card>
              <Card title="CPU">
                <dl className="facts">
                  <dt>Utilization</dt><dd>{show(m.cpu_pct, pct)} (I/O wait {show(m.cpu_iowait_pct, (v) => v + "%")}, steal {show(m.cpu_steal_pct, (v) => v + "%")})</dd>
                  <dt>Temperature</dt><dd>{d.cpu?.temperature ? `${d.cpu.temperature.c} °C (${d.cpu.temperature.sensor})` : <><NA /> <span className="sub">no sensor exposed (common on VPS)</span></>}</dd>
                </dl>
                <h3>Per core</h3>
                {d.cpu?.cores ? <div className="cores">{d.cpu.cores.map((c, i) => <Meter key={i} label={"Core " + i} pct={c} />)}</div> : <NA />}
              </Card>
            </div>

            <Card title="CPU and memory history">
              <div className="grid2">
                <LineChart title="CPU utilization" history={hist} yMax={100} format={pct} series={[{ key: "cpu_pct", label: "CPU", slot: 1 }]} />
                <LineChart title="Memory used" history={hist} yMax={100} format={pct} series={[{ key: "mem_used_pct", label: "RAM", slot: 1 }, { key: "swap_used_pct", label: "Swap", slot: 2 }]} />
              </div>
            </Card>

            <div className="grid2">
              <Card title="Memory">
                <dl className="facts">
                  <dt>Total</dt><dd>{bytes(mem.total_bytes)}</dd>
                  <dt>Used</dt><dd>{bytes(mem.used_bytes)} ({show(m.mem_used_pct, pct)})</dd>
                  <dt>Available</dt><dd>{bytes(mem.available_bytes)}</dd>
                  <dt>Cached and buffers</dt><dd>{bytes(mem.cached_bytes)}</dd>
                  <dt>Swap</dt><dd>{mem.swap_total_bytes === 0 ? "No swap configured" : <>{bytes(mem.swap_used_bytes)} of {bytes(mem.swap_total_bytes)}</>}</dd>
                  <dt>Memory pressure (10 s)</dt><dd>{mem.pressure_some ? `${mem.pressure_some.avg10}% stalled` : <NA />}</dd>
                </dl>
                {m.mem_available_pct !== null && m.mem_available_pct !== undefined && m.mem_available_pct < 15 && <p className="warnline">▲ Memory pressure: only {pct(m.mem_available_pct)} of RAM is available.</p>}
                {mem.pressure_some?.avg10 > 10 && <p className="warnline">▲ Processes are stalling on memory ({mem.pressure_some.avg10}% of the last 10 s).</p>}
              </Card>
              <Card title="Storage">
                {(d.filesystems || []).map((f) => <Meter key={f.label} label={f.label} pct={f.used_pct} warnAt={85}
                  detail={f.total_bytes === null ? "Path not available to the collector" : <>{bytes(f.used_bytes)} used · {bytes(f.available_bytes)} free of {bytes(f.total_bytes)}</>} />)}
                <dl className="facts">
                  <dt>Database</dt><dd>{bytes(d.storage?.database_bytes)} · {num(d.storage?.database_connections)} connections</dd>
                  <dt>Geofabrik dataset cache</dt><dd>{d.storage?.geo ? <>{bytes(d.storage.geo.bytes)} in {d.storage.geo.files} files</> : <NA />}</dd>
                  <dt>Backups</dt><dd>{d.storage?.backups ? <>{bytes(d.storage.backups.bytes)} in {d.storage.backups.files} files{d.storage.backups.newest && <>, newest {when(d.storage.backups.newest)}</>}</> : <NA />}</dd>
                  <dt>Disk I/O latency</dt><dd>{m.disk_latency_ms !== null && m.disk_latency_ms !== undefined ? ms(m.disk_latency_ms) + " per operation" : d.disk_io?.operations === 0 ? "No I/O in the last interval" : <NA />}</dd>
                </dl>
                <h3>Docker volumes</h3>
                {Array.isArray(d.storage?.volumes) ? (
                  <Table search={false} rows={d.storage.volumes} rowKey={(v) => v.name} columns={[{ label: "Volume", key: "name" }, { label: "Size", render: (v) => bytes(v.size_bytes) }]} />
                ) : <><NA /> <span className="sub">{d.storage?.volumes?.error || "Docker metrics are not configured"}</span></>}
              </Card>
            </div>

            <Card title="Disk and network history">
              <div className="grid2">
                <LineChart title="Disk throughput" history={hist} format={rate} series={[{ key: "disk_read_bps", label: "Read", slot: 1 }, { key: "disk_write_bps", label: "Write", slot: 2 }]} />
                <LineChart title="Network traffic" history={hist} format={rate} series={[{ key: "net_rx_bps", label: "Download", slot: 1 }, { key: "net_tx_bps", label: "Upload", slot: 2 }]} />
              </div>
              <p className="sub">
                Total since boot: ↓ {bytes(d.network?.rx_total_bytes)} · ↑ {bytes(d.network?.tx_total_bytes)} on {d.network?.interfaces?.join(", ") || <NA />}.
                Interface error and drop rate: {show(m.net_err_pct, (v) => v + "%")}.
              </p>
            </Card>

            <Card title="Latency">
              <LineChart title="Response time" history={hist} format={ms} series={[
                { key: "api_ms", label: "API", slot: 1 }, { key: "web_ms", label: "Web", slot: 2 }, { key: "pg_ms", label: "PostgreSQL", slot: 3 }, { key: "redis_ms", label: "Redis", slot: 4 },
              ]} />
              <Table search={false} rows={d.probes || []} rowKey={(p) => p.name + p.target} columns={[
                { label: "Check", render: (p) => <b>{p.name}</b> },
                { label: "Target", render: (p) => <code>{p.target || "—"}</code> },
                { label: "Status", render: (p) => p.ok === null ? <Badge tone="muted">Not configured</Badge> : p.ok ? <Badge tone="good">✓ OK</Badge> : <Badge tone="bad">✕ {p.error}</Badge> },
                { label: "Latency", render: (p) => show(p.ms, ms) },
              ]} />
              <p className="sub">DNS and external endpoint checks run only for names and HTTPS URLs an administrator approves under Settings → Monitoring.
                Probe failure rate this sample: {show(m.probe_fail_pct, (v) => v + "%")}.</p>
            </Card>

            <Card title="Containers">
              {containers ? (
                <Table search={false} rows={containers} rowKey={(c) => c.name} columns={[
                  { label: "Container", render: (c) => <><b>{c.service || c.name}</b><div className="sub">{c.name}</div></> },
                  { label: "State", render: (c) => <Badge tone={c.state === "running" ? "good" : "bad"}>{c.state === "running" ? "✓ " : "✕ "}{c.state}</Badge> },
                  { label: "Health", render: (c) => c.health === "none" ? <span className="sub">No health check</span> : <Badge tone={c.health === "healthy" ? "good" : c.health === "starting" ? "warn" : "bad"}>{c.health}</Badge> },
                  { label: "CPU", render: (c) => show(c.cpu_pct, (v) => v + "%") },
                  { label: "Memory", render: (c) => <>{bytes(c.mem_bytes)} / {c.mem_limit_bytes ? bytes(c.mem_limit_bytes) : <span className="sub">no limit</span>}</> },
                  { label: "Network ↓ / ↑", render: (c) => <>{show(c.net_rx_bps, rate)} / {show(c.net_tx_bps, rate)}</> },
                  { label: "Restarts", render: (c) => num(c.restart_count) },
                  { label: "Uptime", render: (c) => c.started_at ? since(c.started_at) : <span className="sub">stopped</span> },
                ]} />
              ) : <p><NA /> {d.container_error || "No sample yet."}</p>}
            </Card>

            <div className="grid2">
              <Card title="Application">
                <dl className="facts">
                  <dt>Next.js frontend</dt><dd>{probeState(d.probes, "Web (Next.js)")}</dd>
                  <dt>NestJS backend</dt><dd>{probeState(d.probes, "API")} · up {duration(app?.uptime_seconds)}</dd>
                  <dt>PostgreSQL</dt><dd>{app?.database.ok ? <Badge tone="good">✓ Healthy</Badge> : <Badge tone="bad">✕ Unreachable</Badge>} {app?.database.latency_ms !== null && app?.database.latency_ms !== undefined ? app.database.latency_ms + " ms" : null}</dd>
                  <dt>Redis and BullMQ</dt><dd>{app?.discovery_queue.ok ? <>{app.discovery_queue.waiting} waiting · {app.discovery_queue.active} active · {app.discovery_queue.failed} failed</> : <Badge tone="bad">✕ Unreachable</Badge>}</dd>
                  <dt>Discovery queue wait</dt><dd>{show(app?.discovery_queue_wait_seconds, (v) => (v ? duration(v) : "Nothing waiting"))}</dd>
                  <dt>Research worker</dt><dd>{app?.worker ? (app.worker.online ? <Badge tone="good">✓ Online ({app.worker.state})</Badge> : <Badge tone="warn">● Offline · last {when(app.worker.heartbeat_at)}</Badge>) : <span className="sub">Never reported</span>}</dd>
                  <dt>Research jobs</dt><dd>{app?.research ? <>{app.research.running ?? 0} running · {app.research.queued ?? 0} queued · {app.research.failed ?? 0} failed</> : <NA />}</dd>
                  <dt>Research queue wait</dt><dd>{d.app ? (d.app.research_queue_wait_s === null ? "Nothing waiting" : duration(d.app.research_queue_wait_s)) : <NA />}</dd>
                  <dt>Research scheduler</dt><dd>{app?.schedulers ? <>{app.schedulers.research_on ? "Research on" : "Research off (Settings)"} · {app.schedulers.research_enabled} active schedule(s){app.schedulers.research_next_run && <> · next {when(app.schedulers.research_next_run)}</>}</> : <NA />}</dd>
                  <dt>Report scheduler</dt><dd>{app?.schedulers ? <>{app.schedulers.reports_enabled} active schedule(s){app.schedulers.reports_last_run && <> · last run {when(app.schedulers.reports_last_run)}</>}{app.schedulers.reports_next_run && <> · next {when(app.schedulers.reports_next_run)}</>}</> : <NA />}</dd>
                  <dt>API requests (5 min)</dt><dd>{app?.api_requests?.count ? <>{app.api_requests.count} · p50 {ms(app.api_requests.p50_ms)} · p95 {ms(app.api_requests.p95_ms)} · 5xx {app.api_requests.error_pct}%</> : "No requests yet"}</dd>
                </dl>
              </Card>
              <Card title="Datasets and AI">
                <dl className="facts">
                  <dt>AI requests today</dt><dd>{num(app?.ai?.[0]?.requests_today)}</dd>
                  <dt>AI tokens today / month</dt><dd>{num(app?.ai?.[0]?.tokens_today)} / {num(app?.ai?.[0]?.tokens_month)}</dd>
                  <dt>AI estimated cost today / month</dt><dd>{usd(app?.ai?.[0]?.cost_today_usd)} / {usd(app?.ai?.[0]?.cost_month_usd)}</dd>
                </dl>
                <h3>Geofabrik datasets</h3>
                <Table search={false} rows={app?.datasets || []} rowKey={(x) => x.district} empty="No dataset is active."
                  columns={[{ label: "District", key: "district" }, { label: "Snapshot", render: (x) => when(x.snapshot) }, { label: "Age", render: (x) => <Badge tone={x.age_days > 60 ? "warn" : "good"}>{x.age_days} days</Badge> }, { label: "Businesses", key: "properties" }]} />
              </Card>
            </div>

            <Card title="Alert rules">
              <p className="sub">Alerts appear here and under Notifications (administrators). Internal email for alerts is off unless Settings → Monitoring → Email alerts is on, and even then nothing is sent: the SMTP transport is not implemented, so each alert records “not-implemented”.</p>
              <div className="wide-table"><Rules ctx={ctx} rules={data.rules} reload={o.reload} /></div>
            </Card>
          </>
        )}
      </State>
      <AlertHistory ctx={ctx} />
    </>
  );
}
function probeState(probes, name) {
  const p = (probes || []).find((x) => x.name === name);
  if (!p) return <NA />;
  if (p.ok === null) return <Badge tone="muted">Not monitored</Badge>;
  return p.ok ? <Badge tone="good">✓ Healthy · {ms(p.ms)}</Badge> : <Badge tone="bad">✕ {p.error}</Badge>;
}
