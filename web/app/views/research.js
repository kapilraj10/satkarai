"use client";
import { useMemo, useState } from "react";
import { Badge, CATEGORIES, Card, Field, Head, LODGING, Pager, PROVINCE_ORDER, State, Table, usePoll, useLoad, when } from "../ui";

const statusTone = { processed: "good", ready: "info", "needs-review": "warn", unsupported: "bad" };

export default function Research({ ctx }) {
  const coverage = useLoad(() => ctx.api("coverage"));
  const status = useLoad(() => ctx.api("research/status"));
  const [page, setPage] = useState(1), [filter, setFilter] = useState("");
  const jobs = useLoad(() => ctx.api("research/jobs?" + new URLSearchParams({ page, size: 20, ...(filter && { state: filter }) })), [page, filter]);
  const open = (status.data?.counts?.queued || 0) + (status.data?.counts?.running || 0);
  usePoll(() => { jobs.reload(); status.reload(); }, open > 0, 5000);
  const [picked, setPicked] = useState([]), [cats, setCats] = useState(LODGING), [max, setMax] = useState(""), [priority, setPriority] = useState(0), [result, setResult] = useState(null);
  const provinces = useMemo(() => {
    const m = new Map(PROVINCE_ORDER.map((p) => [p, []]));
    for (const d of coverage.data || []) (m.get(d.province) || m.set(d.province, []).get(d.province)).push(d);
    return [...m.entries()];
  }, [coverage.data]);
  const toggle = (d) => setPicked((p) => (p.includes(d) ? p.filter((x) => x !== d) : [...p, d]));
  const queue = () =>
    ctx.run(async () => {
      const r = await ctx.api("research/jobs", { districts: picked, categories: cats, priority: Number(priority), ...(max && { max_results: Number(max) }) });
      setResult(r);
      setPicked([]);
      jobs.reload();
      status.reload();
    });
  const control = (j, action) => ctx.run(async () => { await ctx.api(`research/jobs/${j.id}/${action}`, {}); jobs.reload(); status.reload(); });
  const s = status.data;
  return (
    <>
      <Head eyebrow="SATKAR AI / RESEARCH CENTER" title="Research Center">
        Choose provinces and districts to process from the verified offline Nepal extract. One district runs at a time, within the
        configured memory limit. Districts with unmapped or unreviewed municipality boundaries cannot be queued.
      </Head>
      <State loading={status.loading} error={status.error} onRetry={status.reload}>
        {s && (
          <div className="stats">
            <div className={"stat " + (s.settings["research.enabled"] ? "good" : "warn")}>
              <span>Autonomous research</span>
              <b>{s.settings["research.enabled"] ? "Enabled" : "Disabled"}</b>
              <em>{ctx.admin ? <a href="#/settings">Change in Settings</a> : "Set by an administrator"}</em>
            </div>
            <div className={"stat " + (s.worker?.online ? "good" : "warn")}>
              <span>Map worker</span>
              <b>{s.worker ? (s.worker.online ? s.worker.detail?.state || "online" : "Offline") : "No heartbeat"}</b>
              <em>{s.worker ? "Last heartbeat " + when(s.worker.heartbeat_at) : "The worker has not reported yet"}</em>
            </div>
            <div className="stat"><span>Memory limit per job</span><b>{s.settings["research.memory_limit_mb"]} MiB</b><em>Downloads {s.settings["research.allow_download"] ? "allowed" : "disabled"}</em></div>
            <div className="stat"><span>Queue</span><b>{(s.counts.queued || 0) + " queued · " + (s.counts.running || 0) + " running"}</b><em>{(s.counts.failed || 0) + " failed · " + (s.counts.completed || 0) + " completed"}</em></div>
          </div>
        )}
      </State>
      {ctx.admin && (
        <Card title="Queue research" className="searchbox">
          <State loading={coverage.loading} error={coverage.error} onRetry={coverage.reload}>
            <div className="provinces">
              {provinces.map(([province, list]) => {
                const ok = list.filter((d) => d.status !== "unsupported" && d.status !== "needs-review").map((d) => d.district);
                const all = ok.length && ok.every((d) => picked.includes(d));
                return (
                  <fieldset key={province} className="province">
                    <legend>
                      <label><input type="checkbox" checked={!!all} disabled={!ok.length} onChange={() => setPicked((p) => (all ? p.filter((d) => !ok.includes(d)) : [...new Set([...p, ...ok])]))} /> {province}</label>
                      <em>{list.length} districts</em>
                    </legend>
                    <div className="chips">
                      {list.map((d) => (
                        <label key={d.district} title={d.status} className={"chip " + d.status}>
                          <input type="checkbox" aria-label={d.district} disabled={d.status === "unsupported" || d.status === "needs-review"} checked={picked.includes(d.district)} onChange={() => toggle(d.district)} />
                          {d.district}
                          {d.status !== "ready" && <i>{d.status === "processed" ? "✓" : d.status === "unsupported" ? "unsupported" : "review"}</i>}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                );
              })}
            </div>
            <div className="formrow">
              <Field label="Categories">
                <div className="chips">
                  {CATEGORIES.map((c) => (
                    <label key={c} className="chip"><input type="checkbox" checked={cats.includes(c)} onChange={() => setCats((x) => (x.includes(c) ? x.filter((y) => y !== c) : [...x, c]))} />{c}</label>
                  ))}
                </div>
              </Field>
              <Field label="Max results per district" hint="Blank uses the default from Settings"><input type="number" min="1" max="50000" value={max} onChange={(e) => setMax(e.target.value)} /></Field>
              <Field label="Priority" hint="-10 (low) to 10 (high)"><input type="number" min="-10" max="10" value={priority} onChange={(e) => setPriority(e.target.value)} /></Field>
            </div>
            <div className="bar">
              <span>{picked.length} district(s) selected · processed districts are re-researched with the newest local extract</span>
              <button disabled={!picked.length || !cats.length || ctx.busy} onClick={queue}>Queue research</button>
            </div>
            {result && (
              <div className="banner">
                {result.queued.length} job(s) queued{!result.research_enabled && " (research is disabled, so they will wait)"}.
                {result.skipped.length > 0 && <ul>{result.skipped.map((s) => <li key={s.district}><b>{s.district}</b>: {s.reason}</li>)}</ul>}
              </div>
            )}
          </State>
        </Card>
      )}
      <Card title="Research jobs" actions={
        <select aria-label="Job state" value={filter} onChange={(e) => { setFilter(e.target.value); setPage(1); }}>
          <option value="">All states</option>
          {["queued", "running", "paused", "completed", "failed", "cancelled"].map((s) => <option key={s}>{s}</option>)}
        </select>}>
        <State loading={jobs.loading} error={jobs.error} onRetry={jobs.reload}>
          {jobs.data && (
            <>
              <Table search={false} size={20} rows={jobs.data.rows} empty="No research jobs yet."
                columns={[
                  { label: "District", render: (j) => <><b>{j.district}</b><div className="sub">{j.province}</div></> },
                  { label: "State", render: (j) => <><Badge>{j.state}</Badge>{j.control && <div className="sub">{j.control} requested</div>}</> },
                  { label: "Progress", render: (j) => <><progress max="100" value={j.progress} /> <span className="sub">{j.step || ""}</span></> },
                  { label: "Categories", render: (j) => j.categories.join(", ") },
                  { label: "Result", render: (j) => j.state === "completed" ? `${j.result.properties ?? "?"} found · ${j.result.peak_rss_mib ?? "?"} MiB peak · ${j.result.seconds ?? "?"} s` : j.error || "—" },
                  { label: "Attempts", render: (j) => `${j.attempts}/${j.max_attempts}` },
                  { label: "Queued", render: (j) => when(j.created_at) },
                  ...(ctx.admin ? [{ label: "Actions", render: (j) => (
                    <div className="rowactions">
                      {["queued", "running"].includes(j.state) && !j.control && <button className="ghost" onClick={() => control(j, "pause")}>Pause</button>}
                      {j.state === "paused" && <button className="ghost" onClick={() => control(j, "resume")}>Resume</button>}
                      {["queued", "running", "paused"].includes(j.state) && j.control !== "cancel" && <button className="ghost danger" onClick={() => control(j, "cancel")}>Cancel</button>}
                      {["failed", "cancelled"].includes(j.state) && <button className="ghost" onClick={() => control(j, "retry")}>Retry</button>}
                    </div>) }] : []),
                ]} />
              {jobs.data.total > 20 && <Pager page={page} total={jobs.data.total} size={20} onPage={setPage} />}
            </>
          )}
        </State>
      </Card>
    </>
  );
}
