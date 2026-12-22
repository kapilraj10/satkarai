// AI providers, budgets and deterministic intelligence. The platform works without any key:
// scoring, summaries and opportunity analysis have deterministic implementations, and an AI
// narrative is added only when an administrator enables a provider and a budget allows it.
import Anthropic from "@anthropic-ai/sdk";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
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
}
export const cost = (p: Provider, input: number, output: number) =>
  (input * Number(p.input_usd_per_mtok) + output * Number(p.output_usd_per_mtok)) / 1e6;

// Spend and request checks happen before any request. Budgets of 0 block all requests.
export async function allowance(db: Pool, p: Provider) {
  const { rows: [u] } = await db.query(
    `SELECT coalesce(sum(cost_usd) FILTER (WHERE created_at>=date_trunc('day',now())),0)::float AS day,
            coalesce(sum(cost_usd) FILTER (WHERE created_at>=date_trunc('month',now())),0)::float AS month,
            count(*) FILTER (WHERE created_at>=date_trunc('day',now()) AND status<>'blocked')::int AS requests
       FROM ai_usage WHERE provider=$1`, [p.id]);
  const worst = cost(p, 4000, p.max_output_tokens);
  const reasons = [];
  if (!p.enabled) reasons.push("provider disabled");
  if (!p.key_ciphertext) reasons.push("no API key stored");
  if (u.day + worst > Number(p.daily_budget_usd)) reasons.push("daily budget reached");
  if (u.month + worst > Number(p.monthly_budget_usd)) reasons.push("monthly budget reached");
  if (u.requests >= p.daily_request_limit) reasons.push("daily request limit reached");
  return { ...u, reasons };
}

async function call(p: Provider, prompt: string) {
  const key = decrypt(p.key_ciphertext!);
  const base = safeBaseUrl(p.base_url);
  const signal = AbortSignal.timeout(30_000);
  if (p.kind === "anthropic") {
    const client = new Anthropic({ apiKey: key, baseURL: base, maxRetries: 1, timeout: 30_000 });
    const params = {
      model: p.model,
      max_tokens: p.max_output_tokens,
      output_config: { effort: "low" as const },
      system: "You write short, factual business notes for a hotel-software sales team. Use only the facts given. Never invent contact details, ratings or numbers.",
      messages: [{ role: "user" as const, content: prompt }],
    };
    // Refusal fallback (server-side) on models that support it; disclosed in the docs.
    const r = FALLBACK_MODELS.has(p.model)
      ? await client.beta.messages.create({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" })
      : await client.messages.create(params);
    if (r.stop_reason === "refusal") throw Error("The model declined this request");
    const text = r.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
    return { text, input: r.usage.input_tokens, output: r.usage.output_tokens, model: r.model };
  }
  if (p.kind === "openai-compatible") {
    const res = await fetch(base + "/chat/completions", {
      method: "POST", redirect: "error", signal,
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ model: p.model, max_tokens: p.max_output_tokens, messages: [{ role: "user", content: prompt }] }),
    });
    const j: any = await boundedJson(res);
    return { text: String(j.choices?.[0]?.message?.content ?? "").trim(), input: j.usage?.prompt_tokens ?? 0, output: j.usage?.completion_tokens ?? 0, model: p.model };
  }
  const res = await fetch(`${base}/v1beta/models/${encodeURIComponent(p.model)}:generateContent`, {
    method: "POST", redirect: "error", signal,
    headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: p.max_output_tokens } }),
  });
  const j: any = await boundedJson(res);
  return {
    text: String(j.candidates?.[0]?.content?.parts?.map((x: any) => x.text).join("") ?? "").trim(),
    input: j.usageMetadata?.promptTokenCount ?? 0, output: j.usageMetadata?.candidatesTokenCount ?? 0, model: p.model,
  };
}

// Runs one AI request under the master switch, budgets and request limits; always records usage.
export async function narrate(db: Pool, actor: string, purpose: string, target: string, prompt: string) {
  const enabled = (await db.query("SELECT value FROM settings WHERE key='ai.enabled'")).rows[0]?.value === true;
  if (!enabled) return { used: false, note: "AI is disabled in Settings. Deterministic output only." };
  const p: Provider | undefined = (await db.query("SELECT * FROM ai_providers WHERE enabled ORDER BY id LIMIT 1")).rows[0];
  if (!p) return { used: false, note: "No AI provider is enabled. Deterministic output only." };
  const a = await allowance(db, p);
  if (a.reasons.length) {
    await db.query("INSERT INTO ai_usage(provider,model,purpose,target,status,error,actor) VALUES($1,$2,$3,$4,'blocked',$5,$6)",
      [p.id, p.model, purpose, target, a.reasons.join("; "), actor]);
    return { used: false, note: "AI request blocked: " + a.reasons.join("; ") + ". Deterministic output only." };
  }
  try {
    const r = await call(p, prompt);
    const usd = cost(p, r.input, r.output);
    await db.query("INSERT INTO ai_usage(provider,model,purpose,target,input_tokens,output_tokens,cost_usd,status,actor) VALUES($1,$2,$3,$4,$5,$6,$7,'ok',$8)",
      [p.id, r.model, purpose, target, r.input, r.output, usd, actor]);
    return { used: true, text: r.text, provider: p.id, model: r.model, input_tokens: r.input, output_tokens: r.output, cost_usd: usd };
  } catch (e: any) {
    const message = e instanceof Anthropic.APIError ? "Provider HTTP " + e.status : String(e?.message ?? "Provider error").slice(0, 200);
    await db.query("INSERT INTO ai_usage(provider,model,purpose,target,status,error,actor) VALUES($1,$2,$3,$4,'error',$5,$6)",
      [p.id, p.model, purpose, target, message, actor]);
    return { used: false, note: "AI request failed (" + message + "). Deterministic output only." };
  }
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
