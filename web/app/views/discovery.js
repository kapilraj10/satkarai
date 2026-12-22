"use client";
import Search from "../discovery";
import { Badge, Card, Head, State, Table, usePoll, useLoad, when } from "../ui";

// The discovery engine: background research state, live jobs, and the on-demand search tool.
export default function Discovery({ ctx }) {
  const status = useLoad(() => ctx.api("research/status"));
  const live = useLoad(() => ctx.api("research/jobs?size=10"));
  const schedules = useLoad(() => ctx.api("research/schedules"));
  const running = (status.data?.counts?.running || 0) + (status.data?.counts?.queued || 0);
  usePoll(() => { status.reload(); live.reload(); }, running > 0, 4000);
  const s = status.data;
  const enabled = s?.settings["research.enabled"];
  const nextRun = (schedules.data || []).filter((x) => x.enabled).sort((a, b) => new Date(a.next_run_at) - new Date(b.next_run_at))[0];
  return (
    <>
      <Head eyebrow="SATKAR AI / AUTONOMOUS DISCOVERY" title="Autonomous Discovery">
        The background engine processes queued and scheduled districts one at a time. It never imports leads automatically,
        never contacts businesses and never calls public Overpass.
      </Head>
      <State loading={status.loading} error={status.error} onRetry={status.reload}>
        {s && (
          <div className="stats">
            <div className={"stat " + (enabled ? "good" : "warn")}><span>Engine</span><b>{enabled ? "Enabled" : "Disabled (default)"}</b><em>{enabled ? "Jobs are processed in priority order" : "Queued and scheduled jobs wait"}</em></div>
            <div className={"stat " + (s.worker?.online ? "good" : "warn")}><span>Worker heartbeat</span><b>{s.worker ? when(s.worker.heartbeat_at) : "None yet"}</b><em>{s.worker ? (s.worker.online ? "Online · " + (s.worker.detail?.state || "") : "Offline for " + s.worker.age_seconds + " s") : "Start the maps service to process jobs"}</em></div>
            <div className="stat"><span>Next scheduled run</span><b>{nextRun ? when(nextRun.next_run_at) : "No enabled schedule"}</b><em>{nextRun ? nextRun.name : <a href="#/scheduler">Job Scheduler</a>}</em></div>
            <div className="stat"><span>Recovered after restart</span><b>Automatic</b><em>Jobs without a heartbeat for 5 min are re-queued</em></div>
          </div>
        )}
      </State>
      <Card title="Live research jobs" actions={<a href="#/research">Manage in Research Center</a>}>
        <State loading={live.loading} error={live.error} onRetry={live.reload}>
          {live.data && (
            <Table search={false} rows={live.data.rows} empty="No research jobs yet. Queue districts in the Research Center."
              columns={[
                { label: "District", key: "district" },
                { label: "State", render: (j) => <Badge>{j.state}</Badge> },
                { label: "Step", render: (j) => <><progress max="100" value={j.progress} /> {j.step || "—"}</> },
                { label: "Heartbeat", render: (j) => when(j.heartbeat_at) },
                { label: "Run after", render: (j) => (j.state === "queued" ? when(j.run_after) : "—") },
              ]} />
          )}
        </State>
      </Card>
      <Card title="On-demand search">
        <p className="sub">Search processed districts (offline) or the synthetic sandbox, review the results and import only what you approve.</p>
        <Search api={ctx.api} edit={ctx.edit} run={ctx.run} />
      </Card>
    </>
  );
}
