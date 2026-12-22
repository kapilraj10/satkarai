// AI providers, budgets and deterministic intelligence. The platform works without any key:
// scoring, summaries and opportunity analysis have deterministic implementations, and an AI
// narrative is added only when an administrator approves and enables a provider and a budget allows it.
// Providers are tried in priority order; each attempt reserves its worst-case cost atomically.
import Anthropic from "@anthropic-ai/sdk";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { Pool } from "pg";
import { boundedJson } from "./response";

export const AI_KINDS = ["openai-compatible", "anthropic", "gemini"] as const;
export type AiKind = (typeof AI_KINDS)[number];
export const AI_DEFAULTS: Record<AiKind, { base_url: string; model: string }> = {
  anthropic: { base_url: "https://api.anthropic.com", model: "claude-opus-5-5" },
  "openai-compatible": { base_url: "https://api.openai.com/v1", model: "" },
  gemini: { base_url: "https://generativelanguage.googleapis.com", model: "" },
};
// Models that accept the server-side refusal fallback (Anthropic beta).
const FALLBACK_MODELS = new Set(["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"]);

function secretKey() {
  const secret = process.env.APP_SECRET ?? "";
  if (secret.length < 32) throw Error("APP_SECRET must be set (32+ characters) to store provider keys");
  return createHash("sha256").update("satkar-ai-keys:" + secret).digest();
}
export function encrypt(plain: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", secretKey(), iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), body.toString("base64")].join(".");
}
export function decrypt(stored: string) {
  const [v, iv, tag, body] = stored.split(".");
  if (v !== "v1") throw Error("Unknown key format");
  const d = createDecipheriv("aes-256-gcm", secretKey(), Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(body, "base64")), d.final()]).toString("utf8");
}

// SSRF guard: HTTPS, no credentials, no IP literals or local names. Loopback HTTP is
// accepted only when AI_ALLOW_INSECURE_LOCAL=true (automated tests with a local mock).
export function safeBaseUrl(raw: string) {
  const url = new URL(raw);
  const local = process.env.AI_ALLOW_INSECURE_LOCAL === "true" && url.protocol === "http:" && url.hostname === "127.0.0.1";
  if (local) return url.href.replace(/\/$/, "");
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw Error("Use a plain HTTPS URL");
  if (isIP(host.replace(/^\[|\]$/g, "")) || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || !host.includes("."))
    throw Error("Private or local hosts are not allowed");
  return url.href.replace(/\/$/, "");
}

export interface Provider {
  id: string; kind: AiKind; base_url: string; model: string; key_ciphertext: string | null; enabled: boolean;
  input_usd_per_mtok: string; output_usd_per_mtok: string; daily_budget_usd: string; monthly_budget_usd: string;
  daily_request_limit: number; max_output_tokens: number;
  priority: number; approved: boolean; no_charge: boolean; timeout_ms: number; max_retries: number; max_input_chars: number;
  daily_token_limit: number | null; monthly_token_limit: number | null;
  consecutive_failures: number; breaker_open_until: Date | null; rate_limited_until: Date | null;
  last_error: string | null; last_error_at: Date | null; last_success_at: Date | null;
}
export const AI_STATUSES = ["Not Configured", "Ready", "Rate Limited", "Budget Exhausted", "Unavailable", "Disabled"] as const;
export type AiStatus = (typeof AI_STATUSES)[number];

// Circuit breaker: after this many consecutive failures a provider is skipped for a cool-down that
// doubles with each further failure (60 s, 120 s, ... up to 15 minutes). One success closes it.
export const BREAKER_THRESHOLD = 3;
const BREAKER_BASE_S = 60, BREAKER_MAX_S = 900;
// A reservation older than this belongs to a request that never finished (process crash): it is
// closed and its reserved amount is kept as an estimated charge.
const STALE_RESERVATION = "10 minutes";

export const cost = (p: Provider, input: number, output: number) =>
  (input * Number(p.input_usd_per_mtok) + output * Number(p.output_usd_per_mtok)) / 1e6;
const zeroPrices = (p: Provider) => Number(p.input_usd_per_mtok) === 0 && Number(p.output_usd_per_mtok) === 0;
// Potentially billable unless an administrator confirmed no-charge and both prices are zero.
export const billable = (p: Provider) => !(p.no_charge && zeroPrices(p));
// Worst case for a prompt: about one token per 3 characters (conservative) plus the full output limit.
export function estimate(p: Provider, promptChars: number, maxOutput = p.max_output_tokens) {
  const input = Math.ceil(promptChars / 3);
  return { input, output: maxOutput, tokens: input + maxOutput, usd: cost(p, input, maxOutput) };
}

type Q = { query: (sql: string, args?: unknown[]) => Promise<{ rows: any[] }> };
// Spend, tokens and requests for today and this month. In-flight reservations count at their reserved amount.
export async function totals(db: Q, id: string) {
  const { rows: [u] } = await db.query(
    `SELECT coalesce(sum(CASE WHEN status='reserved' THEN reserved_usd ELSE cost_usd END) FILTER (WHERE created_at>=date_trunc('day',now())),0)::float AS day,
            coalesce(sum(CASE WHEN status='reserved' THEN reserved_usd ELSE cost_usd END) FILTER (WHERE created_at>=date_trunc('month',now())),0)::float AS month,
            coalesce(sum(CASE WHEN status='reserved' THEN reserved_tokens ELSE input_tokens+output_tokens END) FILTER (WHERE created_at>=date_trunc('day',now())),0)::int AS tokens_day,
            coalesce(sum(CASE WHEN status='reserved' THEN reserved_tokens ELSE input_tokens+output_tokens END) FILTER (WHERE created_at>=date_trunc('month',now())),0)::int AS tokens_month,
            count(*) FILTER (WHERE created_at>=date_trunc('day',now()) AND status<>'blocked')::int AS requests,
            count(*) FILTER (WHERE status='reserved')::int AS in_flight
       FROM ai_usage WHERE provider=$1`, [id]);
  return u as { day: number; month: number; tokens_day: number; tokens_month: number; requests: number; in_flight: number };
}
// Reasons the next request (of this estimated size) would exceed a limit. Empty means allowed.
export function limitReasons(p: Provider, t: Awaited<ReturnType<typeof totals>>, est: { usd: number; tokens: number }, zeroCost: boolean) {
  const r: string[] = [];
  if (zeroCost && billable(p)) r.push("zero-cost mode blocks potentially billable requests");
  if (t.day + est.usd > Number(p.daily_budget_usd)) r.push("daily budget reached");
  if (t.month + est.usd > Number(p.monthly_budget_usd)) r.push("monthly budget reached");
  if (t.requests >= p.daily_request_limit) r.push("daily request limit reached");
  if (p.daily_token_limit !== null && t.tokens_day + est.tokens > p.daily_token_limit) r.push("daily token limit reached");
  if (p.monthly_token_limit !== null && t.tokens_month + est.tokens > p.monthly_token_limit) r.push("monthly token limit reached");
  return r;
}
// Typical request size used for the status shown on the dashboard.
const TYPICAL_PROMPT_CHARS = 1500;
export function status(p: Provider, t: Awaited<ReturnType<typeof totals>>, zeroCost: boolean, now = Date.now()): { status: AiStatus; reason: string } {
  if (!p.key_ciphertext) return { status: "Not Configured", reason: "No API key stored" };
  if (!p.model) return { status: "Not Configured", reason: "No model set" };
  try { decrypt(p.key_ciphertext); } catch {
    return { status: "Not Configured", reason: "The stored key cannot be decrypted (APP_SECRET is missing or changed). Re-enter the key." };
  }
  if (zeroPrices(p) && !p.no_charge) return { status: "Not Configured", reason: "Set token prices, or confirm the provider is no-charge" };
  if (!p.approved) return { status: "Disabled", reason: "Not approved for use" };
  if (!p.enabled) return { status: "Disabled", reason: "Switched off" };
  if (p.breaker_open_until && +new Date(p.breaker_open_until) > now)
    return { status: "Unavailable", reason: `${p.consecutive_failures} consecutive failures (last: ${p.last_error ?? "unknown"}); retried after ${new Date(p.breaker_open_until).toISOString()}` };
  if (p.rate_limited_until && +new Date(p.rate_limited_until) > now)
    return { status: "Rate Limited", reason: "Provider asked to slow down; retried after " + new Date(p.rate_limited_until).toISOString() };
  const reasons = limitReasons(p, t, estimate(p, TYPICAL_PROMPT_CHARS), zeroCost);
  if (reasons.length) return { status: "Budget Exhausted", reason: reasons.join("; ") };
  return { status: "Ready", reason: "" };
}

// ---------- Atomic budget reservation ----------
// The provider row is locked for the check-and-insert, so concurrent requests are serialized per
// provider and can never reserve more than the remaining budget together.
export async function reserve(pool: Pool, id: string, promptChars: number, meta: { actor: string | null; purpose: string; target: string; request_id: string; fields: string[] }, zeroCost: boolean, maxOutput?: number) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const p: Provider | undefined = (await c.query("SELECT * FROM ai_providers WHERE id=$1 FOR UPDATE", [id])).rows[0];
    if (!p) { await c.query("ROLLBACK"); return { ok: false as const, reasons: ["provider removed"] }; }
    await c.query(`UPDATE ai_usage SET status='error',error='reservation abandoned (request did not finish)',error_kind='abandoned',
        cost_usd=reserved_usd,input_tokens=0,output_tokens=reserved_tokens,cost_basis='estimated'
      WHERE provider=$1 AND status='reserved' AND created_at < now() - $2::interval`, [id, STALE_RESERVATION]);
    const est = estimate(p, promptChars, maxOutput);
    const reasons = limitReasons(p, await totals(c, id), est, zeroCost);
    if (reasons.length) {
      await c.query(`INSERT INTO ai_usage(provider,model,purpose,target,status,error,error_kind,actor,request_id,fields,attempts)
        VALUES($1,$2,$3,$4,'blocked',$5,'limit',$6,$7,$8,0)`, [id, p.model, meta.purpose, meta.target, reasons.join("; "), meta.actor, meta.request_id, meta.fields]);
      await c.query("COMMIT");
      return { ok: false as const, reasons };
    }
    const row = (await c.query(`INSERT INTO ai_usage(provider,model,purpose,target,status,reserved_usd,reserved_tokens,actor,request_id,fields,attempts)
      VALUES($1,$2,$3,$4,'reserved',$5,$6,$7,$8,$9,0) RETURNING id`, [id, p.model, meta.purpose, meta.target, est.usd, est.tokens, meta.actor, meta.request_id, meta.fields])).rows[0];
    await c.query("COMMIT");
    return { ok: true as const, usage: row.id as string, provider: p, est };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
async function finish(db: Q, usage: string, f: { status: "ok" | "error" | "invalid"; model: string; input: number; output: number; cost: number; basis: string; latency: number | null; attempts: number; error?: string; kind?: string }) {
  await db.query(`UPDATE ai_usage SET status=$2,model=$3,input_tokens=$4,output_tokens=$5,cost_usd=$6,cost_basis=$7,latency_ms=$8,attempts=$9,error=$10,error_kind=$11
    WHERE id=$1`, [usage, f.status, f.model, f.input, f.output, f.cost, f.basis, f.latency, f.attempts, f.error ?? null, f.kind ?? null]);
}

// ---------- Provider calls ----------
class HttpFailure extends Error {
  constructor(readonly status: number, readonly retryAfter: number | null) { super("Provider HTTP " + status); }
}
class InvalidResponse extends Error {
  kind = "invalid-response";
  constructor(message: string, readonly usage?: { input: number; output: number; model: string; reported: number | null }) { super(message); }
}
const retryAfter = (v: string | null | undefined) => {
  if (!v) return null;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.min(3600, Math.max(1, n));
  const d = Date.parse(v);
  return Number.isFinite(d) ? Math.min(3600, Math.max(1, Math.round((d - Date.now()) / 1000))) : null;
};
async function request(url: string, init: RequestInit, timeoutMs: number) {
  const res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new HttpFailure(res.status, retryAfter(res.headers.get("retry-after")));
  }
  return (await boundedJson(res)) as any;
}
export type Failure = { kind: "rate-limited" | "auth" | "client" | "server" | "timeout" | "network" | "invalid-response" | "refusal"; message: string; retryable: boolean; retryAfter: number | null };
// Classifies an error into a safe message: never the provider's response body (it can echo input).
export function classify(e: any): Failure {
  const status = e instanceof HttpFailure ? e.status : e instanceof Anthropic.APIError ? e.status : undefined;
  if (e instanceof InvalidResponse) return { kind: e.message.startsWith("refusal") ? "refusal" : "invalid-response", message: e.message, retryable: false, retryAfter: null };
  if (e instanceof Anthropic.APIConnectionTimeoutError || e?.name === "TimeoutError" || e?.name === "AbortError")
    return { kind: "timeout", message: "Request timed out", retryable: false, retryAfter: null };
  if (status === undefined) return { kind: "network", message: "Provider unreachable", retryable: true, retryAfter: null };
  const after = e instanceof HttpFailure ? e.retryAfter : retryAfter((e as any).headers?.get?.("retry-after") ?? (e as any).headers?.["retry-after"]);
  if (status === 429) return { kind: "rate-limited", message: "HTTP 429 rate limited", retryable: false, retryAfter: after ?? 60 };
  if (status === 401 || status === 403) return { kind: "auth", message: "HTTP " + status + " authentication or permission error", retryable: false, retryAfter: null };
  if (status >= 500) return { kind: "server", message: "HTTP " + status + " provider error", retryable: true, retryAfter: null };
  return { kind: "client", message: "HTTP " + status + " request rejected (check model and settings)", retryable: false, retryAfter: null };
}

const SYSTEM = "You write short, factual business notes for a hotel-software sales team. Use only the facts given. Never invent contact details, ratings or numbers.";
type CallResult = { text: string; input: number; output: number; model: string; reported: number | null };
async function call(p: Provider, key: string, prompt: string, maxOutput: number): Promise<CallResult> {
  const base = safeBaseUrl(p.base_url);
  if (p.kind === "anthropic") {
    const client = new Anthropic({ apiKey: key, baseURL: base, maxRetries: 0, timeout: p.timeout_ms });
    const params = {
      model: p.model, max_tokens: maxOutput, output_config: { effort: "low" as const }, system: SYSTEM,
      messages: [{ role: "user" as const, content: prompt }],
    };
    // Server-side refusal fallback on models that support it (disclosed in DEPLOYMENT.md).
    const r = FALLBACK_MODELS.has(p.model)
      ? await client.beta.messages.create({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" })
      : await client.messages.create(params);
    const usage = { input: r.usage?.input_tokens ?? 0, output: r.usage?.output_tokens ?? 0, model: r.model, reported: null };
    if (r.stop_reason === "refusal") throw new InvalidResponse("refusal: the model declined this request", usage);
    return { text: r.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim(), ...usage };
  }
  const headers = { "Content-Type": "application/json" };
  if (p.kind === "openai-compatible") {
    const j = await request(base + "/chat/completions", {
      method: "POST", headers: { ...headers, Authorization: "Bearer " + key },
      body: JSON.stringify({ model: p.model, max_tokens: maxOutput, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }] }),
    }, p.timeout_ms);
    const usage = { input: Number(j?.usage?.prompt_tokens) || 0, output: Number(j?.usage?.completion_tokens) || 0, model: String(j?.model || p.model).slice(0, 120),
      reported: typeof j?.usage?.cost === "number" && j.usage.cost >= 0 ? j.usage.cost : null };
    const choice = j?.choices?.[0];
    if (choice?.finish_reason === "content_filter") throw new InvalidResponse("refusal: content filter", usage);
    const content = choice?.message?.content;
    if (typeof content !== "string") throw new InvalidResponse("no text in the response", usage);
    return { text: content.trim(), ...usage };
  }
  const j = await request(`${base}/v1beta/models/${encodeURIComponent(p.model)}:generateContent`, {
    method: "POST", headers: { ...headers, "x-goog-api-key": key },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: SYSTEM }] }, contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: maxOutput } }),
  }, p.timeout_ms);
  const usage = { input: Number(j?.usageMetadata?.promptTokenCount) || 0, output: Number(j?.usageMetadata?.candidatesTokenCount) || 0, model: p.model, reported: null };
  const cand = j?.candidates?.[0];
  if (j?.promptFeedback?.blockReason || ["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII"].includes(cand?.finishReason))
    throw new InvalidResponse("refusal: blocked by the provider's safety filter", usage);
  const parts = cand?.content?.parts;
  if (!Array.isArray(parts)) throw new InvalidResponse("no text in the response", usage);
  return { text: parts.map((x: any) => (typeof x?.text === "string" ? x.text : "")).join("").trim(), ...usage };
}

// Non-billable connection check: looks up the configured model (no tokens are generated).
export async function checkConnection(p: Provider) {
  const key = decrypt(p.key_ciphertext!);
  const base = safeBaseUrl(p.base_url);
  if (p.kind === "anthropic") {
    const client = new Anthropic({ apiKey: key, baseURL: base, maxRetries: 0, timeout: Math.min(p.timeout_ms, 15000) });
    await client.models.retrieve(p.model);
    return;
  }
  const t = Math.min(p.timeout_ms, 15000);
  if (p.kind === "openai-compatible") {
    try {
      await request(`${base}/models/${encodeURIComponent(p.model)}`, { headers: { Authorization: "Bearer " + key } }, t);
    } catch (e) {
      // Some compatible servers only implement the list endpoint.
      if (!(e instanceof HttpFailure && e.status === 404)) throw e;
      const list = await request(`${base}/models`, { headers: { Authorization: "Bearer " + key } }, t);
      if (!Array.isArray(list?.data) || !list.data.some((m: any) => m?.id === p.model)) throw new InvalidResponse("model " + p.model + " is not offered by this endpoint");
    }
    return;
  }
  await request(`${base}/v1beta/models/${encodeURIComponent(p.model)}`, { headers: { "x-goog-api-key": key } }, t);
}

// ---------- Response validation and data minimization ----------
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/;
const URL_RE = /\bhttps?:\/\/\S+|\bwww\.\S+/i;
const PHONE = /\+\d[\d\s().-]{7,}\d|\b9[678]\d{8}\b|\b0\d{1,2}[\s-]?\d{6,7}\b/;
// Rejects empty, oversized or fabricated output: the facts never contain contact details or links,
// so any in the answer were invented.
export function validate(text: string) {
  const t = (text || "").replace(/\s+\n/g, "\n").trim();
  if (!t) return { ok: false as const, reason: "empty response" };
  if (t.length < 20) return { ok: false as const, reason: "response too short to be meaningful" };
  if (t.length > 4000) return { ok: false as const, reason: "response longer than 4000 characters" };
  if (EMAIL.test(t) || PHONE.test(t) || URL_RE.test(t)) return { ok: false as const, reason: "response contains contact details or links that are not in the facts" };
  return { ok: true as const, text: t };
}
const scrub = (v: string) => v.replace(new RegExp(EMAIL, "g"), "[removed]").replace(new RegExp(URL_RE, "g"), "[removed]")
  .replace(new RegExp(PHONE, "g"), "[removed]").slice(0, 300);
function clean(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return scrub(v);
  if (typeof v === "number" || typeof v === "boolean" || v === null) return v;
  if (Array.isArray(v)) return v.slice(0, 10).map((x) => clean(x, depth + 1));
  if (typeof v === "object" && depth < 3) return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, clean(x, depth + 1)]));
  return null;
}
// Only allow-listed fields leave the server. Free-text notes, user details, identifiers and exact
// addresses are never sent; business names only when Settings → "Share business names" is on.
const ALLOWED: Record<string, string[]> = {
  "lead-summary": ["category", "municipality", "district", "province", "stage", "review", "sources", "verification", "has_street_address"],
  "research-summary": ["district", "lodging", "dining", "leads", "won", "lodging_not_in_crm", "penetration_percent", "top_municipalities", "notes"],
  "connection-test": ["name", "category", "district", "note"],
};
export function minimize(purpose: string, facts: Record<string, unknown>, shareNames: boolean) {
  const allowed = [...(ALLOWED[purpose] ?? []), ...(shareNames && purpose === "lead-summary" ? ["name"] : [])];
  const out: Record<string, unknown> = {};
  for (const k of allowed) if (facts[k] !== undefined && facts[k] !== null && facts[k] !== "") out[k] = clean(facts[k]);
  return { payload: JSON.stringify(out), fields: Object.keys(out) };
}

// ---------- Breaker and rate-limit bookkeeping ----------
async function succeeded(db: Q, id: string) {
  await db.query("UPDATE ai_providers SET consecutive_failures=0,breaker_open_until=NULL,rate_limited_until=NULL,last_success_at=now() WHERE id=$1", [id]);
}
async function failed(db: Q, id: string, f: Failure) {
  if (f.kind === "rate-limited") {
    await db.query("UPDATE ai_providers SET rate_limited_until=now()+make_interval(secs=>$2),last_error=$3,last_error_at=now() WHERE id=$1", [id, f.retryAfter ?? 60, f.message]);
    return;
  }
  await db.query(`UPDATE ai_providers SET consecutive_failures=consecutive_failures+1,last_error=$2,last_error_at=now(),
      breaker_open_until=CASE WHEN consecutive_failures+1 >= $3
        THEN now()+make_interval(secs=>least($5, $4 * power(2, consecutive_failures+1-$3))) ELSE breaker_open_until END
    WHERE id=$1`, [id, f.message, BREAKER_THRESHOLD, BREAKER_BASE_S, BREAKER_MAX_S]);
}

// ---------- The fallback chain ----------
export type Attempt = { provider: string; outcome: "ok" | "skipped" | "blocked" | "error" | "invalid"; reason?: string; latency_ms?: number; attempts?: number };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Tries approved, enabled providers in priority order. Each attempt reserves its worst-case cost
 * atomically first; failures fall through to the next provider, and when none succeeds the local
 * rule-based text is returned. Usage is always recorded; keys never leave this function.
 */
export async function narrate(db: Pool, actor: string | null, purpose: string, target: string,
  input: { facts: Record<string, unknown>; instruction: string; local: string; only?: string; maxOutput?: number }) {
  const settings = Object.fromEntries((await db.query("SELECT key,value FROM settings WHERE key IN ('ai.enabled','ai.zero_cost_mode','ai.share_business_names')")).rows.map((r) => [r.key, r.value]));
  const local = (note: string, attempts: Attempt[] = [], fields: string[] = []) =>
    ({ used: false as const, method: "local" as const, text: input.local, note: note + " Local rule-based output.", attempts, fields });
  if (settings["ai.enabled"] !== true && !input.only) return local("AI is disabled in Settings.");
  const zeroCost = settings["ai.zero_cost_mode"] !== false;
  const providers: Provider[] = input.only
    ? (await db.query("SELECT * FROM ai_providers WHERE id=$1 AND approved", [input.only])).rows
    : (await db.query("SELECT * FROM ai_providers WHERE enabled AND approved ORDER BY priority,id")).rows;
  if (!providers.length) return local(input.only ? "The provider is not approved for use." : "No approved AI provider is enabled.");
  const { payload, fields } = minimize(purpose, input.facts, settings["ai.share_business_names"] === true);
  const prompt = `${input.instruction}\n\nFacts (JSON):\n${payload}`;
  const request_id = randomUUID();
  const attempts: Attempt[] = [];
  for (const p0 of providers) {
    if (!input.only) {
      const st = status(p0, await totals(db, p0.id), zeroCost);
      // Budget limits are decided by the atomic reservation below, with the real prompt size.
      if (st.status !== "Ready" && st.status !== "Budget Exhausted") { attempts.push({ provider: p0.id, outcome: "skipped", reason: st.status + ": " + st.reason }); continue; }
    } else if (!p0.key_ciphertext) { attempts.push({ provider: p0.id, outcome: "skipped", reason: "No API key stored" }); continue; }
    if (prompt.length > p0.max_input_chars) { attempts.push({ provider: p0.id, outcome: "skipped", reason: `prompt of ${prompt.length} characters exceeds the ${p0.max_input_chars} limit` }); continue; }
    let key: string;
    try { key = decrypt(p0.key_ciphertext!); } catch { attempts.push({ provider: p0.id, outcome: "skipped", reason: "stored key cannot be decrypted" }); continue; }
    const maxOutput = Math.min(input.maxOutput ?? p0.max_output_tokens, p0.max_output_tokens);
    const r = await reserve(db, p0.id, prompt.length, { actor, purpose, target, request_id, fields }, zeroCost, maxOutput);
    if (!r.ok) { attempts.push({ provider: p0.id, outcome: "blocked", reason: r.reasons.join("; ") }); continue; }
    const p = r.provider;
    let tries = 0, latency: number | null = null;
    for (;;) {
      tries++;
      const t0 = performance.now();
      try {
        const res = await call(p, key, prompt, maxOutput);
        latency = Math.round(performance.now() - t0);
        const basis = res.reported !== null ? "provider-reported" : res.input || res.output ? "calculated" : "estimated";
        const usd = res.reported ?? (basis === "estimated" ? r.est.usd : cost(p, res.input, res.output));
        const v = validate(res.text);
        if (!v.ok) {
          await finish(db, r.usage, { status: "invalid", model: res.model, input: res.input, output: res.output, cost: usd, basis, latency, attempts: tries, error: v.reason, kind: "invalid-response" });
          await failed(db, p.id, { kind: "invalid-response", message: "invalid response: " + v.reason, retryable: false, retryAfter: null });
          attempts.push({ provider: p.id, outcome: "invalid", reason: v.reason, latency_ms: latency, attempts: tries });
          break;
        }
        await finish(db, r.usage, { status: "ok", model: res.model, input: res.input, output: res.output, cost: usd, basis, latency, attempts: tries });
        await succeeded(db, p.id);
        attempts.push({ provider: p.id, outcome: "ok", latency_ms: latency, attempts: tries });
        return { used: true as const, method: "ai" as const, text: v.text, provider: p.id, model: res.model, input_tokens: res.input, output_tokens: res.output,
          cost_usd: Math.round(usd * 1e6) / 1e6, cost_basis: basis, attempts, fields, request_id };
      } catch (e: any) {
        latency = Math.round(performance.now() - t0);
        const f = classify(e);
        if (f.retryable && tries <= p.max_retries) { await sleep(400 * 2 ** (tries - 1) + Math.random() * 200); continue; }
        const u = e instanceof InvalidResponse ? e.usage : undefined;
        // A timed-out request may still have been processed and billed: its reservation is kept as an estimate.
        const charged = u ? { input: u.input, output: u.output, cost: u.reported ?? cost(p, u.input, u.output), basis: u.reported !== null ? "provider-reported" : "calculated" }
          : f.kind === "timeout" ? { input: 0, output: 0, cost: r.est.usd, basis: "estimated" } : { input: 0, output: 0, cost: 0, basis: "none" };
        await finish(db, r.usage, { status: u ? "invalid" : "error", model: u?.model ?? p.model, ...charged, latency, attempts: tries, error: f.message, kind: f.kind });
        await failed(db, p.id, f);
        attempts.push({ provider: p.id, outcome: u ? "invalid" : "error", reason: f.message, latency_ms: latency, attempts: tries });
        break;
      }
    }
  }
  const summary = attempts.map((a) => `${a.provider}: ${a.reason ?? a.outcome}`).join("; ");
  return local("AI request not completed (" + summary + ").", attempts, fields);
}
// Explainable, deterministic lead score (0–100). Every point has a stated reason.
export function score(lead: any) {
  const factors: { factor: string; points: number; reason: string }[] = [];
  const add = (factor: string, points: number, reason: string) => factors.push({ factor, points, reason });
  const lodging = ["Hotel", "Resort", "Guesthouse", "Homestay", "Lodge"];
  if (lodging.includes(lead.category)) add("category", 30, lead.category + " is a lodging business (core HMS market)");
  else if (lead.category) add("category", 10, lead.category + " is a dining business (secondary market)");
  else add("category", 0, "Category unknown");
  const sources = Number(lead.source_count ?? 1);
  add("evidence", Math.min(sources, 3) * 5, sources + " independent source record(s)");
  if (lead.address && !/^Map pin /.test(lead.address)) add("address", 10, "Street address is mapped");
  else add("address", 0, "Only a map pin; address needs confirmation");
  if (lead.verification === "source-confirmed") add("verification", 15, "Source-confirmed listing");
  else add("verification", 0, "Unverified map data");
  if (lead.review_status === "approved") add("review", 20, "Approved by a reviewer");
  else if (lead.review_status === "rejected") add("review", -40, "Rejected by a reviewer");
  else add("review", 0, "Awaiting manual review");
  const stage = { qualified: 15, won: 0, lost: -20, new: 5 }[lead.stage as string] ?? 0;
  add("stage", stage, "Pipeline stage: " + lead.stage);
  const total = Math.max(0, Math.min(100, factors.reduce((s, f) => s + f.points, 0)));
  return { score: total, factors, method: "deterministic-v1" };
}

export function leadSummary(lead: any) {
  const where = [lead.city, lead.district, lead.province].filter(Boolean).join(", ");
  return `${lead.name} is a ${lead.category ?? "hospitality business"} in ${where || "an unrecorded location"}` +
    `${lead.address ? `, recorded at ${lead.address}` : ""}. Review status: ${lead.review_status}; stage: ${lead.stage}. ` +
    `Evidence: ${lead.source_count ?? 1} source record(s)${lead.dataset_version ? ` from dataset ${String(lead.dataset_version).slice(0, 12)}` : ""}. ` +
    "Contact permission is not implied by any listing.";
}
