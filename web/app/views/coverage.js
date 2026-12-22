"use client";
import { useMemo, useState } from "react";
import { Badge, Card, Head, PROVINCE_ORDER, State, Table, num, useLoad, when } from "../ui";

const tone = { processed: "good", ready: "info", "needs-review": "warn", unsupported: "bad" };
const explain = {
  processed: "A verified dataset is active.",
  ready: "Every municipality boundary is mapped; research can be queued.",
  "needs-review": "One or more municipality names differ from OSM and need administrator approval.",
  unsupported: "Some municipality boundaries are missing from OSM; the district cannot be processed without fabricating them.",
};

function District({ ctx, name }) {
  const d = useLoad(() => ctx.api("coverage/" + encodeURIComponent(name)), [name]);
  const approve = (m) => ctx.run(async () => { await ctx.api("coverage/review", { district: name, municipality: m.municipality }); d.reload(); });
  return (
    <>
      <Head eyebrow="GEOGRAPHIC COVERAGE / DISTRICT" title={name} actions={<a className="button ghost" href="#/coverage">All districts</a>} />
      <State loading={d.loading} error={d.error} onRetry={d.reload}>
        {d.data && (
          <>
            <Card title="Active dataset">
              {d.data.active ? (
                <dl className="facts">
                  <dt>Version</dt><dd><code>{d.data.active.version.slice(0, 16)}</code></dd>
                  <dt>Snapshot</dt><dd>{when(d.data.active.snapshot)}</dd>
                  <dt>Activated</dt><dd>{when(d.data.active.activated_at)}</dd>
                  <dt>Source</dt><dd>{d.data.active.source_url}</dd>
                  <dt>Businesses</dt><dd>{num(d.data.active.metrics.properties)} {d.data.active.metrics.truncated && <Badge tone="warn">result limit reached</Badge>}</dd>
                  <dt>Peak memory</dt><dd>{d.data.active.metrics.preprocess?.peak_rss_mib ? d.data.active.metrics.preprocess.peak_rss_mib + " MiB" : "—"}</dd>
                </dl>
              ) : <p className="sub">Not processed. Nothing is shown for this district until research completes.</p>}
            </Card>
            <Card title="Municipalities">
              <Table rows={d.data.municipalities} rowKey={(m) => m.municipality}
                columns={[
                  { label: "Municipality", key: "municipality" },
                  { label: "OSM relation", render: (m) => (m.relation ? <a href={"https://www.openstreetmap.org/relation/" + m.relation} target="_blank" rel="noreferrer">{m.relation}</a> : <Badge tone="bad">not mapped</Badge>) },
                  { label: "OSM name", render: (m) => m.osm_name || "—" },
                  { label: "Name check", render: (m) => (m.name_check ? <Badge tone={m.name_check === "review" ? "warn" : "good"}>{m.name_check}</Badge> : "—") },
                  { label: "Businesses", key: "properties" },
                  ...(ctx.admin ? [{ label: "Action", render: (m) => m.name_check === "review" && <button className="ghost" onClick={() => window.confirm(`Confirm that OSM "${m.osm_name}" is the municipality "${m.municipality}"?`) && approve(m)}>Approve match</button> }] : []),
                ]} />
            </Card>
            <Card title="Research history">
              <Table search={false} rows={d.data.history} empty="No research has run for this district."
                columns={[{ label: "State", render: (j) => <Badge>{j.state}</Badge> }, { label: "Queued", render: (j) => when(j.created_at) }, { label: "Finished", render: (j) => when(j.finished_at) }, { label: "Result", render: (j) => j.error || (j.result.properties !== undefined ? j.result.properties + " businesses" : "—") }]} />
            </Card>
          </>
        )}
      </State>
    </>
  );
}

export default function Coverage({ ctx, params }) {
  const data = useLoad(() => ctx.api("coverage"));
  const [status, setStatus] = useState("");
  const counts = useMemo(() => (data.data || []).reduce((m, d) => ({ ...m, [d.status]: (m[d.status] || 0) + 1 }), {}), [data.data]);
  if (params[0]) return <District ctx={ctx} name={decodeURIComponent(params[0])} />;
  const rows = (data.data || []).filter((d) => !status || d.status === status);
  return (
    <>
      <Head eyebrow="SATKAR AI / GEOGRAPHIC COVERAGE" title="Geographic Coverage"
        actions={<button className="ghost" onClick={() => ctx.download("coverage?format=csv", "coverage.csv")}>Export CSV</button>}>
        All 7 provinces and 77 districts. Coverage is claimed only for districts with an active, verified dataset.
      </Head>
      <div className="stats">
        {["processed", "ready", "needs-review", "unsupported"].map((s) => (
          <button key={s} className={"stat " + tone[s] + (status === s ? " on" : "")} onClick={() => setStatus(status === s ? "" : s)} title={explain[s]}>
            <span>{s.replace("-", " ")}</span><b>{counts[s] ?? 0}</b><em>{explain[s]}</em>
          </button>
        ))}
      </div>
      <State loading={data.loading} error={data.error} onRetry={data.reload}>
        {PROVINCE_ORDER.map((p) => {
          const list = rows.filter((d) => d.province === p);
          if (!list.length) return null;
          return (
            <Card key={p} title={p + " · " + list.length + " districts"}>
              <Table search={false} size={40} rows={list} rowKey={(d) => d.district}
                columns={[
                  { label: "District", render: (d) => <a href={"#/coverage/" + encodeURIComponent(d.district)}><b>{d.district}</b></a> },
                  { label: "Status", render: (d) => <Badge tone={tone[d.status]}>{d.status}</Badge> },
                  { label: "Municipalities mapped", render: (d) => `${d.mapped}/${d.municipalities}` + (d.review ? ` · ${d.review} to review` : "") },
                  { label: "Businesses", render: (d) => (d.properties ?? "—") },
                  { label: "Snapshot", render: (d) => (d.snapshot ? String(d.snapshot).slice(0, 10) : "—") },
                  { label: "Last research", render: (d) => (d.last_job_state ? <Badge>{d.last_job_state}</Badge> : "—") },
                ]} />
            </Card>
          );
        })}
      </State>
    </>
  );
}
