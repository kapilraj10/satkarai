"use client";
import { useState } from "react";
import { Badge, Card, Head, State, Table, useLoad, when } from "../ui";

const titles = {
  "daily-discovery": "Daily discovery report", "weekly-intelligence": "Weekly intelligence report", "new-businesses": "New businesses",
  "district-coverage": "District coverage", "lead-pipeline": "Lead pipeline", "system-health": "System health",
};
function Summary({ value }) {
  if (value === null || value === undefined) return <span className="na">Unavailable</span>;
  if (Array.isArray(value)) return value.length ? <Table search={false} rows={value} columns={Object.keys(value[0]).map((k) => ({ label: k, render: (r) => <Summary value={r[k]} /> }))} /> : "none";
  if (typeof value === "object") return <dl className="facts">{Object.entries(value).map(([k, v]) => <div key={k} className="factrow"><dt>{k.replace(/_/g, " ")}</dt><dd><Summary value={v} /></dd></div>)}</dl>;
  return String(value);
}
function Report({ ctx, id }) {
  const r = useLoad(() => ctx.api("reports/" + id), [id]);
  const rows = r.data?.content.rows || [];
  return (
    <>
      <Head eyebrow="REPORTS / RUN" title={titles[r.data?.kind] || "Report"}
        actions={<>
          <button className="ghost" onClick={() => ctx.download(`reports/${id}?format=csv`, (r.data?.kind || "report") + ".csv")}>Download CSV</button>
          <button className="ghost" onClick={() => window.print()}>Print</button>
          <a className="button ghost" href="#/reports">All reports</a>
        </>}>
        {r.data && "Generated " + when(r.data.created_at) + (r.data.created_by ? " by " + r.data.created_by : " by the scheduler")}
      </Head>
      <State loading={r.loading} error={r.error} onRetry={r.reload}>
        {r.data && (
          <>
            <Card title="Summary"><Summary value={r.data.content.summary} /></Card>
            <Card title={`Details (${rows.length} rows)`}>
              <Table rows={rows} size={50} empty="No rows for this period." columns={Object.keys(rows[0] || {}).map((k) => ({ label: k.replace(/_/g, " "), key: k, render: (x) => <Summary value={x[k]} />, text: (x) => x[k] }))} />
            </Card>
          </>
        )}
      </State>
    </>
  );
}
export default function Reports({ ctx, params }) {
  const data = useLoad(() => ctx.api("reports"));
  const [days, setDays] = useState("");
  if (params[0]) return <Report ctx={ctx} id={params[0]} />;
  const run = (kind) => ctx.run(async () => {
    const r = await ctx.api("reports", { kind, ...(days && { days: Number(days) }) });
    location.hash = "#/reports/" + r.id;
  });
  return (
    <>
      <Head eyebrow="SATKAR AI / REPORTS AND ANALYTICS" title="Reports and Analytics">
        Generate a report from current data. Each run is stored, can be downloaded as CSV and printed.
      </Head>
      <State loading={data.loading} error={data.error} onRetry={data.reload}>
        {data.data && (
          <>
            <div className="banner">
              Internal email delivery is <b>{data.data.email.enabled ? "switched on" : "switched off"}</b> and the SMTP transport is
              <b> not implemented</b>, so no email is sent. External marketing email and SMS are disabled.
            </div>
            {ctx.edit && (
              <Card title="Generate">
                <div className="bar"><label>Period (days) <input type="number" min="1" max="366" placeholder="default" value={days} onChange={(e) => setDays(e.target.value)} /></label></div>
                <div className="reportgrid">
                  {data.data.kinds.map((k) => <button key={k} className="ghost tile" disabled={ctx.busy} onClick={() => run(k)}><b>{titles[k]}</b><span>{k}</span></button>)}
                </div>
              </Card>
            )}
            <Card title="Recent reports">
              <Table rows={data.data.runs} empty="No reports generated yet."
                columns={[
                  { label: "Report", render: (r) => <a href={"#/reports/" + r.id}>{titles[r.kind]}</a>, text: (r) => r.kind },
                  { label: "Generated", render: (r) => when(r.created_at) },
                  { label: "By", render: (r) => r.created_by || "scheduler" },
                  { label: "Email", render: (r) => <Badge tone={r.delivery === "sent" ? "good" : "muted"}>{r.delivery}</Badge> },
                  { label: "CSV", render: (r) => <button className="ghost" onClick={() => ctx.download(`reports/${r.id}?format=csv`, r.kind + ".csv")}>Download</button> },
                ]} />
            </Card>
          </>
        )}
      </State>
    </>
  );
}
