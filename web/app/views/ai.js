"use client";
import { useState } from "react";
import { Badge, Card, Field, Head, State, Table, num, usd, useLoad, when } from "../ui";

function ProviderForm({ ctx, data, existing, done }) {
  const kind0 = existing?.kind || "anthropic";
  const [f, setF] = useState(existing ? { ...existing, api_key: "" } : {
    id: "", kind: kind0, base_url: data.defaults[kind0].base_url, model: data.defaults[kind0].model, enabled: false, api_key: "",
    input_usd_per_mtok: 0, output_usd_per_mtok: 0, daily_budget_usd: 0, monthly_budget_usd: 0, daily_request_limit: 0, max_output_tokens: 600,
  });
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }));
  const save = () => ctx.run(async () => {
    const { id, api_key, ...rest } = f;
    const body = { kind: rest.kind, base_url: rest.base_url, model: rest.model, enabled: !!rest.enabled, ...(api_key && { api_key }) };
    for (const k of ["input_usd_per_mtok", "output_usd_per_mtok", "daily_budget_usd", "monthly_budget_usd", "daily_request_limit", "max_output_tokens"]) body[k] = Number(rest[k]);
    await ctx.api("ai/providers/" + id, body, "PUT");
    done();
  });
  return (
    <div className="formrow">
      <Field label="Identifier" hint="Lowercase letters, numbers and -"><input value={f.id} disabled={!!existing} onChange={(e) => set("id", e.target.value)} placeholder="anthropic-main" /></Field>
      <Field label="Provider type">
        <select value={f.kind} onChange={(e) => setF((x) => ({ ...x, kind: e.target.value, base_url: data.defaults[e.target.value].base_url, model: data.defaults[e.target.value].model || x.model }))}>
          {data.kinds.map((k) => <option key={k}>{k}</option>)}
        </select>
      </Field>
      <Field label="Base URL" hint="HTTPS only; private and local hosts are refused"><input value={f.base_url} onChange={(e) => set("base_url", e.target.value)} /></Field>
      <Field label="Model"><input value={f.model} onChange={(e) => set("model", e.target.value)} /></Field>
      <Field label="API key" hint={existing?.has_key ? "Stored encrypted. Leave blank to keep it." : "Stored encrypted; never shown again"}><input type="password" autoComplete="off" value={f.api_key} onChange={(e) => set("api_key", e.target.value)} /></Field>
      <Field label="Input price (USD per million tokens)"><input type="number" min="0" step="0.01" value={f.input_usd_per_mtok} onChange={(e) => set("input_usd_per_mtok", e.target.value)} /></Field>
      <Field label="Output price (USD per million tokens)"><input type="number" min="0" step="0.01" value={f.output_usd_per_mtok} onChange={(e) => set("output_usd_per_mtok", e.target.value)} /></Field>
      <Field label="Daily budget (USD)" hint="0 blocks all requests"><input type="number" min="0" step="0.01" value={f.daily_budget_usd} onChange={(e) => set("daily_budget_usd", e.target.value)} /></Field>
      <Field label="Monthly budget (USD)"><input type="number" min="0" step="0.01" value={f.monthly_budget_usd} onChange={(e) => set("monthly_budget_usd", e.target.value)} /></Field>
      <Field label="Requests per day"><input type="number" min="0" value={f.daily_request_limit} onChange={(e) => set("daily_request_limit", e.target.value)} /></Field>
      <Field label="Max output tokens"><input type="number" min="16" max="4000" value={f.max_output_tokens} onChange={(e) => set("max_output_tokens", e.target.value)} /></Field>
      <label className="check"><input type="checkbox" checked={!!f.enabled} onChange={(e) => set("enabled", e.target.checked)} /> Provider enabled</label>
      <button disabled={!f.id || !f.model || ctx.busy} onClick={save}>{existing ? "Save provider" : "Add provider"}</button>
    </div>
  );
}

export default function AI({ ctx }) {
  const locations = useLoad(() => ctx.api("coverage"));
  const processed = (locations.data || []).filter((d) => d.status === "processed");
  const [district, setDistrict] = useState("");
  const facts = useLoad(() => (district ? ctx.api("ai/district/" + encodeURIComponent(district)) : Promise.resolve(null)), [district]);
  const [summary, setSummary] = useState(null), [editing, setEditing] = useState(null);
  const providers = useLoad(() => (ctx.admin ? ctx.api("ai/providers") : Promise.resolve(null)));
  const usage = useLoad(() => (ctx.admin ? ctx.api("ai/usage") : Promise.resolve(null)));
  const o = facts.data?.opportunity;
  return (
    <>
      <Head eyebrow="SATKAR AI / AI INTELLIGENCE" title="AI Intelligence">
        Lead scores, summaries and district opportunity analysis are computed deterministically from stored data and work without any
        API key. An optional AI provider can add a short narrative, only when enabled and within its budget.
      </Head>
      <Card title="District opportunity">
        <select aria-label="Processed district" value={district} onChange={(e) => { setDistrict(e.target.value); setSummary(null); }}>
          <option value="">Choose a processed district</option>
          {processed.map((d) => <option key={d.district}>{d.district}</option>)}
        </select>
        {!processed.length && !locations.loading && <p className="sub">No district has been processed yet.</p>}
        <State loading={facts.loading && !!district} error={facts.error}>
          {o && (
            <>
              <div className="stats">
                <div className="stat"><span>Lodging businesses mapped</span><b>{num(o.lodging)}</b></div>
                <div className="stat"><span>Dining businesses mapped</span><b>{num(o.dining)}</b></div>
                <div className="stat"><span>Lodging not yet in CRM</span><b>{num(o.lodging_not_in_crm)}</b></div>
                <div className="stat"><span>Won / lodging</span><b>{o.penetration_percent === null ? "—" : o.penetration_percent + "%"}</b></div>
              </div>
              <ul className="plain">{o.notes.map((n) => <li key={n}>{n}</li>)}</ul>
              <h3>Top municipalities</h3>
              <ul className="bars">{o.top_municipalities.map((m) => <li key={m.municipality}><span>{m.municipality}</span><i style={{ width: (100 * m.n) / o.top_municipalities[0].n + "%" }} /><b>{m.n}</b></li>)}</ul>
              {ctx.edit && <button className="ghost" onClick={() => ctx.run(async () => setSummary(await ctx.api(`ai/district/${encodeURIComponent(district)}/summary`, {})))}>Generate briefing</button>}
              {summary && <div className="banner">{summary.ai.used ? <><b>AI briefing ({summary.ai.model}, {usd(summary.ai.cost_usd)}):</b> {summary.ai.text}</> : summary.ai.note}</div>}
            </>
          )}
        </State>
      </Card>
      {ctx.admin && (
        <>
          <Card title="AI providers">
            <State loading={providers.loading} error={providers.error} onRetry={providers.reload}>
              {providers.data && (
                <>
                  <p className="sub">
                    AI is <b>{providers.data.ai_enabled ? "enabled" : "disabled"}</b> (switch in <a href="#/settings">Settings</a>).
                    {!providers.data.secret_configured && " APP_SECRET is not configured on the server, so keys cannot be stored."}
                    {" "}No AI provider is active until you enable it, store a key and set a budget.
                  </p>
                  <Table search={false} rows={providers.data.providers} empty="No AI provider configured. Deterministic intelligence is in use."
                    columns={[
                      { label: "Provider", render: (p) => <><b>{p.id}</b><div className="sub">{p.kind} · {p.model}</div></> },
                      { label: "Key", render: (p) => (p.has_key ? <Badge tone="good">stored</Badge> : <Badge tone="muted">none</Badge>) },
                      { label: "Status", render: (p) => (p.allowance.reasons.length ? <span className="sub">{p.allowance.reasons.join("; ")}</span> : <Badge tone="good">ready</Badge>) },
                      { label: "Spent today / month", render: (p) => <>{usd(p.allowance.day)} / {usd(p.allowance.month)}<div className="sub">budget {usd(p.daily_budget_usd)} / {usd(p.monthly_budget_usd)}</div></> },
                      { label: "Requests today", render: (p) => `${p.allowance.requests} / ${p.daily_request_limit}` },
                      { label: "Actions", render: (p) => <div className="rowactions"><button className="ghost" onClick={() => setEditing(p)}>Edit</button>{p.has_key && <button className="ghost danger" onClick={() => window.confirm("Delete the stored key for " + p.id + "?") && ctx.run(async () => { await ctx.api(`ai/providers/${p.id}/key`, undefined, "DELETE"); providers.reload(); })}>Delete key</button>}</div> },
                    ]} />
                  <details className="create" open={!!editing} key={editing?.id || "new"}>
                    <summary>{editing ? "Edit " + editing.id : "Add provider"}</summary>
                    <ProviderForm ctx={ctx} data={providers.data} existing={editing} done={() => { setEditing(null); providers.reload(); }} />
                  </details>
                </>
              )}
            </State>
          </Card>
          <Card title="Usage (last 31 days)">
            <State loading={usage.loading} error={usage.error} onRetry={usage.reload}>
              {usage.data && (
                <Table rows={usage.data.daily} empty="No AI requests have been made." rowKey={(r) => r.day + r.provider}
                  columns={[
                    { label: "Day", render: (r) => String(r.day).slice(0, 10) },
                    { label: "Provider", key: "provider" },
                    { label: "Requests", key: "requests" },
                    { label: "Blocked", key: "blocked" },
                    { label: "Errors", key: "errors" },
                    { label: "Tokens in / out", render: (r) => `${num(r.input_tokens)} / ${num(r.output_tokens)}` },
                    { label: "Cost", render: (r) => usd(r.cost_usd) },
                  ]} />
              )}
            </State>
          </Card>
        </>
      )}
    </>
  );
}
