"use client";
import { useState } from "react";
import Drafts from "../drafts";
import { Badge, CATEGORIES, Card, Field, Head, Pager, State, Table, qs, useLoad, when } from "../ui";

function Detail({ ctx, id }) {
  const d = useLoad(() => ctx.api("crm/leads/" + id), [id]);
  const [notes, setNotes] = useState(null), [tags, setTags] = useState(null), [intel, setIntel] = useState(null);
  const lead = d.data?.lead;
  const save = (body) => ctx.run(async () => { await ctx.api("crm/leads/" + id, body, "PATCH"); d.reload(); });
  const review = (decision) => ctx.run(async () => { await ctx.api(`crm/leads/${id}/review`, { decision }); d.reload(); });
  const analyse = () => ctx.run(async () => { setIntel(await ctx.api(`crm/leads/${id}/intelligence`, {})); });
  return (
    <>
      <Head eyebrow="LEAD MANAGEMENT / LEAD" title={lead?.name || "Lead"} actions={<a className="button ghost" href="#/leads">Back to leads</a>} />
      <State loading={d.loading} error={d.error} onRetry={d.reload}>
        {lead && (
          <div className="grid2">
            <Card title="Record">
              <dl className="facts">
                <dt>Category</dt><dd>{lead.category || "—"}</dd>
                <dt>Location</dt><dd>{[lead.city, lead.district, lead.province].filter(Boolean).join(", ")}</dd>
                <dt>Address</dt><dd>{lead.address}</dd>
                <dt>Coordinates</dt><dd>{lead.latitude ? `${lead.latitude.toFixed(5)}, ${lead.longitude.toFixed(5)}` : "—"}</dd>
                <dt>Verification</dt><dd><Badge tone="warn">{lead.verification || "unverified"}</Badge></dd>
                <dt>Dataset</dt><dd><code>{lead.dataset_version?.slice(0, 12) || "—"}</code></dd>
                <dt>Review</dt><dd><Badge>{lead.review_status}</Badge> {lead.reviewed_at && "on " + when(lead.reviewed_at)}</dd>
                <dt>Stage</dt>
                <dd>
                  {ctx.edit ? (
                    <select aria-label="Stage" value={lead.stage} onChange={(e) => save({ stage: e.target.value })}>{["new", "qualified", "won", "lost"].map((s) => <option key={s}>{s}</option>)}</select>
                  ) : lead.stage}
                </dd>
              </dl>
              {ctx.edit && (
                <div className="rowactions">
                  <button disabled={lead.review_status === "approved"} onClick={() => review("approved")}>Approve</button>
                  <button className="ghost danger" disabled={lead.review_status === "rejected"} onClick={() => review("rejected")}>Reject</button>
                  {lead.review_status !== "pending" && <button className="ghost" onClick={() => review("pending")}>Back to pending</button>}
                </div>
              )}
              <h3>Sources</h3>
              <ul className="plain">{d.data.sources.map((s) => <li key={s.url}><a href={s.url} target="_blank" rel="noreferrer">{s.url}</a> <span className="sub">{s.provider || "manual"} · {when(s.observed_at)}</span></li>)}</ul>
            </Card>
            <Card title="Notes and tags">
              <Field label="Notes">
                <textarea value={notes ?? lead.notes} disabled={!ctx.edit} maxLength={4000} onChange={(e) => setNotes(e.target.value)} />
              </Field>
              <Field label="Tags" hint="Comma separated; letters, numbers, spaces, - and _">
                <input value={tags ?? lead.tags.join(", ")} disabled={!ctx.edit} onChange={(e) => setTags(e.target.value)} />
              </Field>
              {ctx.edit && <button disabled={notes === null && tags === null} onClick={() => { save({ ...(notes !== null && { notes }), ...(tags !== null && { tags: tags.split(",").map((t) => t.trim()).filter(Boolean) }) }); setNotes(null); setTags(null); }}>Save notes and tags</button>}
              <h3>Lead score <Badge tone="info">{d.data.score.score}/100</Badge></h3>
              <ul className="plain">{d.data.score.factors.map((f) => <li key={f.factor}><b>{f.points > 0 ? "+" + f.points : f.points}</b> {f.reason}</li>)}</ul>
              {ctx.edit && <button className="ghost" onClick={analyse}>Generate summary</button>}
              {intel && (
                <div className="banner">
                  <p>{intel.summary}</p>
                  {intel.ai.used ? <p><b>AI ({intel.ai.provider} · {intel.ai.model}):</b> {intel.ai.text}</p> : <p className="sub">{intel.ai.note}</p>}
                </div>
              )}
            </Card>
            <Card title="Consent history">
              <Table search={false} rows={d.data.consent} empty="No consent recorded. Permission is unknown."
                columns={[{ label: "Channel", key: "channel" }, { label: "Decision", render: (c) => <Badge>{c.decision}</Badge> }, { label: "Evidence", key: "evidence" }, { label: "When", render: (c) => when(c.recorded_at) }]} />
            </Card>
            <Card title="Activity">
              <Table search={false} rows={d.data.activity} empty="No activity."
                columns={[{ label: "Action", key: "action" }, { label: "By", key: "email" }, { label: "When", render: (a) => when(a.recorded_at) }]} />
            </Card>
          </div>
        )}
      </State>
    </>
  );
}

export default function Leads({ ctx, params }) {
  const [tab, setTab] = useState("leads");
  const [f, setF] = useState({ q: "", stage: "", review: "", tag: "", district: "", category: "" });
  const [applied, apply] = useState(f), [page, setPage] = useState(1);
  const query = qs({ ...applied, page, size: 50 });
  const data = useLoad(() => (params[0] ? Promise.resolve(null) : ctx.api("crm/leads?" + query)), [query, params[0]]);
  const dups = useLoad(() => (tab === "duplicates" ? ctx.api("crm/duplicates") : Promise.resolve([])), [tab]);
  if (params[0]) return <Detail ctx={ctx} id={params[0]} />;
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }));
  return (
    <>
      <Head eyebrow="SATKAR AI / LEAD MANAGEMENT" title="Lead Management"
        actions={<button className="ghost" onClick={() => ctx.download("crm/leads?" + qs({ ...applied, format: "csv" }), "leads.csv")}>Export CSV</button>}>
        Every lead needs manual review before outreach. Listing a business never implies permission to contact it.
      </Head>
      <nav className="tabs">
        {[["leads", "Leads"], ["duplicates", "Possible duplicates"], ["drafts", "Campaign drafts & consent"]].map(([k, l]) => (
          <button key={k} aria-pressed={tab === k} onClick={() => setTab(k)}>{l}</button>
        ))}
      </nav>
      {tab === "leads" && (
        <Card>
          <form className="filters" onSubmit={(e) => { e.preventDefault(); apply(f); setPage(1); }}>
            <input type="search" placeholder="Search name, city, address, notes" value={f.q} onChange={(e) => set("q", e.target.value)} />
            <select aria-label="Review" value={f.review} onChange={(e) => set("review", e.target.value)}><option value="">Any review</option><option>pending</option><option>approved</option><option>rejected</option></select>
            <select aria-label="Stage" value={f.stage} onChange={(e) => set("stage", e.target.value)}><option value="">Any stage</option>{["new", "qualified", "won", "lost"].map((s) => <option key={s}>{s}</option>)}</select>
            <select aria-label="Category" value={f.category} onChange={(e) => set("category", e.target.value)}><option value="">Any category</option>{CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select>
            <input placeholder="District" value={f.district} onChange={(e) => set("district", e.target.value)} />
            <input placeholder="Tag" value={f.tag} onChange={(e) => set("tag", e.target.value)} />
            <button className="ghost">Apply</button>
          </form>
          <State loading={data.loading} error={data.error} onRetry={data.reload} empty={data.data && !data.data.total && "No leads match. Add businesses from the Business Directory or Autonomous Discovery."}>
            {data.data && (
              <>
                <Table search={false} size={50} rows={data.data.rows}
                  columns={[
                    { label: "Lead", render: (l) => <><a href={"#/leads/" + l.id}><b>{l.name}</b></a><div className="sub">{l.category || "—"} · {l.address}</div></> },
                    { label: "Location", render: (l) => <>{l.city}<div className="sub">{l.district || ""}</div></> },
                    { label: "Review", render: (l) => <Badge>{l.review_status}</Badge> },
                    { label: "Stage", key: "stage" },
                    { label: "Tags", render: (l) => l.tags.map((t) => <Badge key={t} tone="muted">{t}</Badge>) },
                    { label: "Sources", key: "source_count" },
                    { label: "Added", render: (l) => when(l.created_at) },
                  ]} />
                <Pager page={page} total={data.data.total} size={50} onPage={setPage} />
              </>
            )}
          </State>
        </Card>
      )}
      {tab === "duplicates" && (
        <Card title="Possible duplicates">
          <p className="sub">Same district with the same name (ignoring punctuation and spacing), or mapped within about 50 m. Review each pair; nothing is merged automatically.</p>
          <State loading={dups.loading} error={dups.error} onRetry={dups.reload}>
            <Table rows={dups.data || []} empty="No likely duplicates found." rowKey={(p) => p.first.id + p.second.id}
              columns={[
                { label: "Reason", key: "reason" },
                { label: "First", render: (p) => <a href={"#/leads/" + p.first.id}>{p.first.name} · {p.first.address}</a>, text: (p) => p.first.name },
                { label: "Second", render: (p) => <a href={"#/leads/" + p.second.id}>{p.second.name} · {p.second.address}</a>, text: (p) => p.second.name },
              ]} />
          </State>
        </Card>
      )}
      {tab === "drafts" && <Card><Drafts api={ctx.api} run={ctx.run} edit={ctx.edit} /></Card>}
    </>
  );
}
