"use client";
import { useState } from "react";
import { Badge, Card, Field, Head, State, Table, num, usd, useLoad, when } from "../ui";

// Status is shown with an icon and words, never colour alone.
const STATUS = {
  Ready: ["good", "✓"], "Rate Limited": ["warn", "◔"], "Budget Exhausted": ["warn", "●"],
  Unavailable: ["bad", "✕"], Disabled: ["muted", "○"], "Not Configured": ["muted", "–"],
};
const BASIS = {
  "provider-reported": "Actual (reported by the provider)",
  calculated: "Calculated: provider-reported tokens × your prices",
  estimated: "Estimated: no usage reported, reservation charged",
  none: "No cost",
};
const ms = (v) => (v === null || v === undefined ? "—" : v + " ms");
const blankNum = (v) => (v === "" || v === null || v === undefined ? null : Number(v));

function ProviderForm({ ctx, data, existing, done }) {
  const kind0 = existing?.kind || "anthropic";
  const [f, setF] = useState(existing ? { ...existing, api_key: "", daily_token_limit: existing.daily_token_limit ?? "", monthly_token_limit: existing.monthly_token_limit ?? "" } : {
    id: "", kind: kind0, base_url: data.defaults[kind0].base_url, model: data.defaults[kind0].model, enabled: false, approved: false, no_charge: false, api_key: "",
    input_usd_per_mtok: 0, output_usd_per_mtok: 0, daily_budget_usd: 0, monthly_budget_usd: 0, daily_request_limit: 0, max_output_tokens: 600,
    priority: 100, timeout_ms: 30000, max_retries: 1, max_input_chars: 4000, daily_token_limit: "", monthly_token_limit: "",
  });
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }));
  const save = () => ctx.run(async () => {
    const body = { kind: f.kind, base_url: f.base_url, model: f.model, enabled: !!f.enabled, approved: !!f.approved, no_charge: !!f.no_charge, ...(f.api_key && { api_key: f.api_key }) };
    for (const k of ["input_usd_per_mtok", "output_usd_per_mtok", "daily_budget_usd", "monthly_budget_usd", "daily_request_limit", "max_output_tokens", "priority", "timeout_ms", "max_retries", "max_input_chars"]) body[k] = Number(f[k]);
    body.daily_token_limit = blankNum(f.daily_token_limit);
    body.monthly_token_limit = blankNum(f.monthly_token_limit);
    await ctx.api("ai/providers/" + f.id, body, "PUT");
    done();
  });
  const n = (k, label, hint, attrs = {}) => <Field label={label} hint={hint}><input type="number" value={f[k]} onChange={(e) => set(k, e.target.value)} {...attrs} /></Field>;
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
      {n("input_usd_per_mtok", "Input price (USD per million tokens)", "From the provider's price list", { min: 0, step: 0.01 })}
      {n("output_usd_per_mtok", "Output price (USD per million tokens)", undefined, { min: 0, step: 0.01 })}
      {n("daily_budget_usd", "Daily budget (USD)", "0 blocks all billable requests", { min: 0, step: 0.01 })}
      {n("monthly_budget_usd", "Monthly budget (USD)", undefined, { min: 0, step: 0.01 })}
      {n("daily_request_limit", "Requests per day", "0 blocks all requests", { min: 0 })}
      <Field label="Daily token limit" hint="Empty = no token limit"><input type="number" min="0" value={f.daily_token_limit} onChange={(e) => set("daily_token_limit", e.target.value)} /></Field>
      <Field label="Monthly token limit" hint="Empty = no token limit"><input type="number" min="0" value={f.monthly_token_limit} onChange={(e) => set("monthly_token_limit", e.target.value)} /></Field>
      {n("max_output_tokens", "Max output tokens", undefined, { min: 16, max: 4000 })}
      {n("max_input_chars", "Max prompt characters", "Longer prompts are not sent", { min: 500, max: 20000 })}
      {n("priority", "Priority", "Lower is tried first", { min: 1, max: 1000 })}
      {n("timeout_ms", "Timeout (ms)", "2,000–120,000", { min: 2000, max: 120000 })}
      {n("max_retries", "Retries on provider errors", "0–2; timeouts and rate limits are not retried", { min: 0, max: 2 })}
      <label className="check"><input type="checkbox" checked={!!f.no_charge} onChange={(e) => set("no_charge", e.target.checked)} /> Confirmed no-charge (self-hosted or free plan with billing disabled; prices must be 0)</label>
      <label className="check"><input type="checkbox" checked={!!f.approved} onChange={(e) => setF((x) => ({ ...x, approved: e.target.checked, enabled: e.target.checked && x.enabled }))} /> Approved: terms, billing and data processing reviewed</label>
      <label className="check"><input type="checkbox" checked={!!f.enabled} disabled={!f.approved} onChange={(e) => set("enabled", e.target.checked)} /> Provider enabled</label>
      <button disabled={!f.id || !f.model || ctx.busy} onClick={save}>{existing ? "Save provider" : "Add provider"}</button>
    </div>
  );
}

function Switch({ label, on, onChange, confirmOn, confirmOff }) {
  return (
    <label className="switch">
      <input type="checkbox" role="switch" aria-label={label} checked={on}
        onChange={(e) => { const q = e.target.checked ? confirmOn : confirmOff; (!q || window.confirm(q)) && onChange(e.target.checked); }} />
      <span>{label}: {on ? "On" : "Off"}</span>
    </label>
  );
}

function Providers({ ctx }) {
  const d = useLoad(() => ctx.api("ai/providers"));
  const [editing, setEditing] = useState(null), [tests, setTests] = useState({}), [saved, setSaved] = useState(0);
  const data = d.data;
  const setting = (key, value) => ctx.run(async () => { await ctx.api("settings", { key, value }, "PATCH"); d.reload(); });
  const manage = (id, body) => ctx.run(async () => { await ctx.api("ai/providers/" + id, body, "PATCH"); d.reload(); });
  const move = (i, dir) => {
    const ids = data.providers.map((p) => p.id);
    [ids[i], ids[i + dir]] = [ids[i + dir], ids[i]];
    ctx.run(async () => { await ctx.api("ai/providers/order", { ids }); d.reload(); });
  };
  const test = (p, mode) => {
    if (mode === "generate" && !window.confirm(`Send a short synthetic prompt to ${p.id}? This may be billed by the provider (budget and zero-cost rules apply).`)) return;
    ctx.run(async () => { const r = await ctx.api(`ai/providers/${p.id}/test`, { mode }); setTests((t) => ({ ...t, [p.id]: r })); d.reload(); });
  };
  return (
    <Card title="AI providers">
      <State loading={d.loading} error={d.error} onRetry={d.reload}>
        {data && (
          <>
            <div className="switches">
              <Switch label="AI narratives" on={data.ai_enabled} onChange={(v) => setting("ai.enabled", v)} confirmOn="Allow approved, enabled providers to add narratives within their budgets?" />
              <Switch label="Zero-cost mode" on={data.zero_cost_mode} onChange={(v) => setting("ai.zero_cost_mode", v)}
                confirmOff="Turning zero-cost mode off allows requests that the provider may bill, within each provider's budget. Continue?" />
              <Switch label="Share business names" on={data.share_business_names} onChange={(v) => setting("ai.share_business_names", v)}
                confirmOn="Send business names to external providers? Names of homestays can be personal names." />
            </div>
            <p className="sub">
              Providers are tried in the order below; if one fails, is rate limited, over budget or unavailable, the next is tried, and when none
              succeeds the local rule-based text is used. Each request reserves its worst-case cost first, so concurrent requests cannot exceed a budget.
              {data.zero_cost_mode && <> <b>Zero-cost mode is on:</b> only providers confirmed no-charge (with zero prices) are called.</>}
              {!data.secret_configured && " APP_SECRET is not configured on the server, so keys cannot be stored."}
              {" "}Only allow-listed facts are sent: no notes, contact details, user data or exact addresses{data.share_business_names ? "" : ", and no business names"}.
            </p>
            <div className="wide-table"><Table search={false} rows={data.providers} rowKey={(p) => p.id} empty="No AI provider configured. Local rule-based intelligence is in use."
              columns={[
                { label: "Order", render: (p) => { const i = data.providers.indexOf(p); return <span className="inline"><button className="ghost mini" aria-label={"Move " + p.id + " up"} disabled={!i} onClick={() => move(i, -1)}>↑</button> <button className="ghost mini" aria-label={"Move " + p.id + " down"} disabled={i === data.providers.length - 1} onClick={() => move(i, 1)}>↓</button> <span className="sub">{p.priority}</span></span>; } },
                { label: "Provider", render: (p) => <><b>{p.id}</b><div className="sub">{p.kind} · {p.model}</div><div className="sub">{p.has_key ? "key stored (encrypted)" : "no key"}{p.no_charge ? " · no-charge" : ""}</div></> },
                { label: "Status", render: (p) => { const [tone, icon] = STATUS[p.status]; return <><Badge tone={tone}>{icon} {p.status}</Badge>{p.reason && <div className="sub">{p.reason}</div>}</>; } },
                { label: "Approved / on", render: (p) => (
                  <span className="inline">
                    <input type="checkbox" aria-label={"Approve " + p.id} checked={p.approved} onChange={(e) => (!e.target.checked || window.confirm(`Confirm that ${p.id}'s terms, billing and data processing were reviewed.`)) && manage(p.id, { approved: e.target.checked })} />
                    {" "}<input type="checkbox" role="switch" aria-label={"Enable " + p.id} checked={p.enabled} disabled={!p.approved} onChange={(e) => manage(p.id, { enabled: e.target.checked })} />
                  </span>) },
                { label: "Today", render: (p) => <>{usd(p.totals.day)} / {usd(p.daily_budget_usd)}<div className="sub">{num(p.totals.tokens_day)}{p.daily_token_limit !== null ? " / " + num(p.daily_token_limit) : ""} tokens · {p.totals.requests} / {p.daily_request_limit} requests{p.totals.in_flight ? ` · ${p.totals.in_flight} in flight` : ""}</div></> },
                { label: "Month", render: (p) => <>{usd(p.totals.month)} / {usd(p.monthly_budget_usd)}<div className="sub">{num(p.totals.tokens_month)}{p.monthly_token_limit !== null ? " / " + num(p.monthly_token_limit) : ""} tokens</div></> },
                { label: "Last 24 h", render: (p) => p.last_24h ? <><span>{p.last_24h.ok} ok · {p.last_24h.errors} errors · {p.last_24h.invalid} invalid</span><div className="sub">{p.last_24h.rate_limited} rate limited · {p.last_24h.timeouts} timeouts · p50 {ms(p.last_24h.p50_ms)} · p95 {ms(p.last_24h.p95_ms)}</div></> : <span className="sub">No requests</span> },
                { label: "Last test", render: (p) => { const t = tests[p.id]; return t ? <><Badge tone={t.ok ? "good" : "bad"}>{t.ok ? "✓ Passed" : "✕ Failed"}</Badge><div className="sub">{t.message} · {ms(t.latency_ms)}{t.billable && t.cost_usd !== undefined ? ` · ${usd(t.cost_usd)} (${t.cost_basis})` : ""}</div></> : p.last_test_at ? <><Badge tone={p.last_test_ok ? "good" : "bad"}>{p.last_test_ok ? "✓" : "✕"} {when(p.last_test_at)}</Badge><div className="sub">{p.last_test_message}</div></> : <span className="sub">Not tested</span>; } },
                { label: "Actions", render: (p) => (
                  <div className="rowactions">
                    <button className="ghost" disabled={!p.has_key} onClick={() => test(p, "auth")} title="Checks the key and model without generating tokens">Test connection</button>
                    <button className="ghost" disabled={!p.has_key || !p.approved} onClick={() => test(p, "generate")} title="Synthetic prompt; may be billed">Test generation</button>
                    {(p.status === "Unavailable" || p.status === "Rate Limited") && <button className="ghost" onClick={() => ctx.run(async () => { await ctx.api(`ai/providers/${p.id}/reset`, {}); d.reload(); })}>Reset circuit</button>}
                    <button className="ghost" onClick={() => setEditing(p)}>Edit</button>
                    {p.has_key && <button className="ghost danger" onClick={() => window.confirm("Delete the stored key for " + p.id + "?") && ctx.run(async () => { await ctx.api(`ai/providers/${p.id}/key`, undefined, "DELETE"); d.reload(); })}>Delete key</button>}
                  </div>) },
              ]} /></div>
            <details className="create" open={!!editing} key={(editing?.id || "new") + saved}>
              <summary>{editing ? "Edit " + editing.id : "Add provider"}</summary>
              <ProviderForm ctx={ctx} data={data} existing={editing} done={() => { setEditing(null); setSaved((n) => n + 1); d.reload(); }} />
            </details>
          </>
        )}
      </State>
    </Card>
  );
}

function Usage({ ctx }) {
  const u = useLoad(() => ctx.api("ai/usage"));
  const [period, setPeriod] = useState("daily");
  const costCols = [
    { label: "Tokens in / out", render: (r) => `${num(r.input_tokens)} / ${num(r.output_tokens)}` },
    { label: "Actual (provider-reported)", render: (r) => usd(r.cost_reported_usd) },
    { label: "Calculated", render: (r) => usd(r.cost_calculated_usd) },
    { label: "Estimated", render: (r) => usd(r.cost_estimated_usd) },
    { label: "Reserved (in flight)", render: (r) => usd(r.reserved_usd) },
  ];
  return (
    <Card title="Usage and cost">
      <p className="sub">
        <b>Actual</b> costs are amounts the provider returned with the response. <b>Calculated</b> costs multiply the provider's reported token
        counts by the prices you configured. <b>Estimated</b> costs are charged when a request timed out or reported no usage, using the
        worst-case reservation. Your provider's invoice is the final record.
      </p>
      <div className="tabs">{[["daily", "Daily (31 days)"], ["monthly", "Monthly (12 months)"], ["recent", "Recent requests"]].map(([k, l]) => <button key={k} aria-pressed={period === k} onClick={() => setPeriod(k)}>{l}</button>)}</div>
      <State loading={u.loading} error={u.error} onRetry={u.reload}>
        {u.data && period !== "recent" && (
          <Table rows={u.data[period]} empty="No AI requests have been made." rowKey={(r) => r.period + r.provider}
            columns={[
              { label: period === "daily" ? "Day" : "Month", render: (r) => String(r.period).slice(0, period === "daily" ? 10 : 7) },
              { label: "Provider", key: "provider" },
              { label: "Requests", render: (r) => <>{r.requests}<div className="sub">{r.ok} ok · {r.errors} errors · {r.invalid} invalid · {r.blocked} blocked</div></> },
              ...costCols,
            ]} />
        )}
        {u.data && period === "recent" && (
          <Table rows={u.data.recent} empty="No AI requests have been made."
            columns={[
              { label: "Time", render: (r) => when(r.created_at) },
              { label: "Provider", render: (r) => <><b>{r.provider}</b><div className="sub">{r.purpose} · {String(r.request_id || "").slice(0, 8)}</div></> },
              { label: "Status", render: (r) => <><Badge tone={r.status === "ok" ? "good" : r.status === "blocked" || r.status === "reserved" ? "warn" : "bad"}>{r.status}</Badge>{r.error && <div className="sub">{r.error}</div>}</> },
              { label: "Latency", render: (r) => <>{ms(r.latency_ms)}<div className="sub">{r.attempts} attempt(s)</div></> },
              { label: "Tokens", render: (r) => `${num(r.input_tokens)} / ${num(r.output_tokens)}` },
              { label: "Cost", render: (r) => <>{usd(r.status === "reserved" ? r.reserved_usd : r.cost_usd)}<div className="sub">{r.status === "reserved" ? "Reserved" : BASIS[r.cost_basis]}</div></> },
              { label: "Data sent", render: (r) => <span className="sub">{(r.fields || []).join(", ") || "—"}</span> },
            ]} />
        )}
      </State>
    </Card>
  );
}

export default function AI({ ctx }) {
  const locations = useLoad(() => ctx.api("coverage"));
  const processed = (locations.data || []).filter((d) => d.status === "processed");
  const [district, setDistrict] = useState("");
  const facts = useLoad(() => (district ? ctx.api("ai/district/" + encodeURIComponent(district)) : Promise.resolve(null)), [district]);
  const [summary, setSummary] = useState(null);
  const o = facts.data?.opportunity;
  return (
    <>
      <Head eyebrow="SATKAR AI / AI INTELLIGENCE" title="AI Intelligence">
        Lead scores, summaries and district opportunity analysis are computed locally from stored data and work without any API key.
        Approved AI providers can add a short narrative within their budgets, with automatic fallback to the next provider and to local text.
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
              {summary && (
                <div className="banner">
                  {summary.ai.used
                    ? <><b>AI briefing ({summary.ai.provider} · {summary.ai.model}, {usd(summary.ai.cost_usd)} {summary.ai.cost_basis}):</b> {summary.ai.text}</>
                    : <><b>Local briefing:</b> {summary.ai.text}<div className="sub">{summary.ai.note}</div></>}
                </div>
              )}
            </>
          )}
        </State>
      </Card>
      {ctx.admin && (
        <>
          <Providers ctx={ctx} />
          <Usage ctx={ctx} />
        </>
      )}
    </>
  );
}
