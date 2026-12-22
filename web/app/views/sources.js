"use client";
import { Badge, Card, Head, State, Table, num, when } from "../ui";
import { useLoad } from "../ui";

const tone = { operational: "good", "test-only": "info", "no-data": "warn", disabled: "muted", expired: "bad", "not-implemented": "muted" };
export default function Sources({ ctx }) {
  const d = useLoad(() => ctx.api("sources"));
  return (
    <>
      <Head eyebrow="SATKAR AI / DATA SOURCES" title="Data Sources">
        Where business records come from, their terms, quotas and health. Planned sources are listed for transparency and are not operational.
      </Head>
      <State loading={d.loading} error={d.error} onRetry={d.reload}>
        {d.data && (
          <>
            <div className="stats">
              <div className={"stat " + (d.data.policy.overpass_live === "disabled" ? "good" : "warn")}><span>Public Overpass (live)</span><b>{d.data.policy.overpass_live}</b><em>Live requests to public servers</em></div>
              <div className={"stat " + (d.data.policy.downloads ? "warn" : "good")}><span>Extract downloads</span><b>{d.data.policy.downloads ? "allowed" : "disabled"}</b><em>Research uses the cached verified extract unless allowed</em></div>
              <div className="stat"><span>Processed district datasets</span><b>{d.data.datasets.length}</b></div>
            </div>
            <Card title="Configured providers">
              <Table search={false} rows={d.data.providers}
                columns={[
                  { label: "Provider", render: (p) => <><b>{p.id}</b><div className="sub">{p.kind}</div></> },
                  { label: "Status", render: (p) => <Badge tone={tone[p.status]}>{p.status}</Badge> },
                  { label: "Terms / approval", render: (p) => <>{/^https:/.test(p.terms) ? <a href={p.terms} target="_blank" rel="noreferrer">{p.terms}</a> : p.terms}<div className="sub">{p.approval}{p.valid_until && " · valid until " + String(p.valid_until).slice(0, 10)}</div></> },
                  { label: "Used today", render: (p) => `${p.used_today} / ${p.daily_limit}` },
                  { label: "Last used", render: (p) => when(p.last_used) },
                  { label: "Failures (7 days)", key: "failures_week" },
                ]} />
            </Card>
            <Card title="Offline datasets">
              <Table search={false} rows={d.data.datasets} empty="No district dataset is active."
                columns={[
                  { label: "District", key: "district" },
                  { label: "Snapshot", render: (x) => when(x.snapshot) },
                  { label: "Businesses", render: (x) => num(x.properties) },
                  { label: "Source", render: (x) => <><div>{x.source_url}</div><div className="sub">md5 {x.md5}</div></> },
                  { label: "Attribution", key: "attribution" },
                ]} />
            </Card>
            <Card title="Planned sources (not operational)">
              <Table search={false} rows={d.data.future}
                columns={[{ label: "Source", key: "name" }, { label: "Status", render: (s) => <Badge tone={tone[s.status]}>{s.status}</Badge> }, { label: "Why", key: "reason" }]} />
            </Card>
          </>
        )}
      </State>
    </>
  );
}
