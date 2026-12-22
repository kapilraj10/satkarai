"use client";
import { useState } from "react";
import { Badge, CATEGORIES, Card, Field, Head, LODGING, State, Table, useLoad, when } from "../ui";

export default function Scheduler({ ctx }) {
  const research = useLoad(() => ctx.api("research/schedules"));
  const reports = useLoad(() => ctx.api("reports"));
  const locations = useLoad(() => ctx.api("locations"));
  const [form, setForm] = useState({ name: "", districts: [], categories: LODGING, max_results: 5000, interval_hours: 168, priority: 0, enabled: false });
  const [rform, setR] = useState({ kind: "daily-discovery", frequency: "daily", recipients: "", enabled: false });
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const save = () => ctx.run(async () => {
    await ctx.api("research/schedules", { ...form, max_results: Number(form.max_results), interval_hours: Number(form.interval_hours), priority: Number(form.priority) });
    setForm((f) => ({ ...f, name: "", districts: [] }));
    research.reload();
  });
  const update = (s, body) => ctx.run(async () => { await ctx.api("research/schedules/" + s.id, body, "PATCH"); research.reload(); });
  const remove = (s) => window.confirm("Delete schedule " + s.name + "?") && ctx.run(async () => { await ctx.api("research/schedules/" + s.id, undefined, "DELETE"); research.reload(); });
  const saveReport = () => ctx.run(async () => {
    await ctx.api("reports/schedules", { ...rform, recipients: rform.recipients.split(/[\s,]+/).filter(Boolean) });
    reports.reload();
  });
  const updateReport = (s, body) => ctx.run(async () => { await ctx.api("reports/schedules/" + s.id, body, "PATCH"); reports.reload(); });
  return (
    <>
      <Head eyebrow="SATKAR AI / JOB SCHEDULER" title="Job Scheduler">
        Recurring research and report jobs. New schedules are created disabled. Research schedules only queue jobs; they run
        when autonomous research is enabled in Settings.
      </Head>
      <Card title="Research schedules">
        <State loading={research.loading} error={research.error} onRetry={research.reload}>
          {research.data && (
            <Table rows={research.data} empty="No research schedules." label="research schedules"
              columns={[
                { label: "Name", key: "name" },
                { label: "Districts", render: (s) => s.districts.join(", "), text: (s) => s.districts.join(" ") },
                { label: "Every", render: (s) => (s.interval_hours % 24 ? s.interval_hours + " h" : s.interval_hours / 24 + " day(s)") },
                { label: "Next run", render: (s) => when(s.next_run_at) },
                { label: "Last run", render: (s) => when(s.last_run_at) },
                { label: "Status", render: (s) => <Badge tone={s.enabled ? "good" : "muted"}>{s.enabled ? "enabled" : "disabled"}</Badge> },
                ...(ctx.admin ? [{ label: "Actions", render: (s) => (
                  <div className="rowactions">
                    <button className="ghost" onClick={() => update(s, { enabled: !s.enabled })}>{s.enabled ? "Disable" : "Enable"}</button>
                    <button className="ghost" onClick={() => update(s, { next_run_at: new Date().toISOString() })}>Run next</button>
                    <button className="ghost danger" onClick={() => remove(s)}>Delete</button>
                  </div>) }] : []),
              ]} />
          )}
        </State>
        {ctx.admin && (
          <details className="create">
            <summary>New research schedule</summary>
            <div className="formrow">
              <Field label="Name"><input value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="Karnali weekly" /></Field>
              <Field label="Districts" hint="Hold Ctrl / Cmd to select several">
                <select multiple size={8} aria-label="Schedule districts" value={form.districts} onChange={(e) => set("districts", [...e.target.selectedOptions].map((o) => o.value))}>
                  {(locations.data || []).map((l) => <option key={l.district} value={l.district}>{l.province.replace(" Pradesh", "")} · {l.district}</option>)}
                </select>
              </Field>
              <Field label="Categories">
                <div className="chips">{CATEGORIES.map((c) => <label key={c} className="chip"><input type="checkbox" checked={form.categories.includes(c)} onChange={() => set("categories", form.categories.includes(c) ? form.categories.filter((x) => x !== c) : [...form.categories, c])} />{c}</label>)}</div>
              </Field>
              <Field label="Every (hours)"><input type="number" min="1" max="8760" value={form.interval_hours} onChange={(e) => set("interval_hours", e.target.value)} /></Field>
              <Field label="Max results"><input type="number" min="1" max="50000" value={form.max_results} onChange={(e) => set("max_results", e.target.value)} /></Field>
              <Field label="Priority"><input type="number" min="-10" max="10" value={form.priority} onChange={(e) => set("priority", e.target.value)} /></Field>
              <label className="check"><input type="checkbox" checked={form.enabled} onChange={(e) => set("enabled", e.target.checked)} /> Enable now</label>
            </div>
            <button disabled={!form.name || !form.districts.length || !form.categories.length || ctx.busy} onClick={save}>Create schedule</button>
          </details>
        )}
      </Card>
      <Card title="Report schedules">
        <State loading={reports.loading} error={reports.error} onRetry={reports.reload}>
          {reports.data && (
            <>
              <p className="sub">
                Email delivery is {reports.data.email.enabled ? "switched on" : "switched off"}; the SMTP transport is not implemented,
                so scheduled reports are stored and shown in Reports only.
              </p>
              <Table search={false} rows={reports.data.schedules} empty="No report schedules."
                columns={[
                  { label: "Report", key: "kind" },
                  { label: "Frequency", key: "frequency" },
                  { label: "Recipients", render: (s) => s.recipients.join(", ") || "—" },
                  { label: "Next run", render: (s) => when(s.next_run_at) },
                  { label: "Status", render: (s) => <Badge tone={s.enabled ? "good" : "muted"}>{s.enabled ? "enabled" : "disabled"}</Badge> },
                  ...(ctx.admin ? [{ label: "Actions", render: (s) => <button className="ghost" onClick={() => updateReport(s, { enabled: !s.enabled })}>{s.enabled ? "Disable" : "Enable"}</button> }] : []),
                ]} />
              {ctx.admin && (
                <details className="create">
                  <summary>New report schedule</summary>
                  <div className="formrow">
                    <Field label="Report"><select value={rform.kind} onChange={(e) => setR({ ...rform, kind: e.target.value })}>{reports.data.kinds.map((k) => <option key={k}>{k}</option>)}</select></Field>
                    <Field label="Frequency"><select value={rform.frequency} onChange={(e) => setR({ ...rform, frequency: e.target.value })}><option>daily</option><option>weekly</option></select></Field>
                    <Field label="Internal recipients" hint="Stored for when delivery is built; nothing is sent now"><input value={rform.recipients} onChange={(e) => setR({ ...rform, recipients: e.target.value })} placeholder="owner@yourcompany.com" /></Field>
                    <label className="check"><input type="checkbox" checked={rform.enabled} onChange={(e) => setR({ ...rform, enabled: e.target.checked })} /> Enable now</label>
                  </div>
                  <button disabled={ctx.busy} onClick={saveReport}>Create report schedule</button>
                </details>
              )}
            </>
          )}
        </State>
      </Card>
    </>
  );
}
