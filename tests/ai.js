// AI provider reliability with loopback mocks of the Anthropic, OpenAI-compatible and Gemini APIs.
// Synthetic records only; no external network and no billable request.
const assert = require("node:assert/strict");
const http = require("node:http");

const GOOD = "This synthetic lodge is a likely fit for hotel software; verify its room count first.";
// One mock server per provider kind. `plan` holds behaviours consumed per generation request.
function mockServer(kind) {
  const m = { kind, calls: 0, auth: 0, bodies: [], plan: [], fallback: { text: GOOD }, delay: 0, authStatus: 200 };
  m.server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const json = (code, obj, headers = {}) => { res.writeHead(code, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };
      if (req.method === "GET") {
        m.auth++;
        if (m.authStatus !== 200) return json(m.authStatus, { error: { message: "bad key " + (req.headers.authorization || req.headers["x-api-key"] || req.headers["x-goog-api-key"]) } });
        const id = decodeURIComponent(req.url.split("/").pop());
        return json(200, kind === "anthropic" ? { id, type: "model", display_name: id, created_at: "2026-01-01T00:00:00Z" } : kind === "gemini" ? { name: "models/" + id } : { id, object: "model" });
      }
      m.calls++;
      m.bodies.push(body);
      const b = m.plan.length ? m.plan.shift() : m.fallback;
      const delay = b.delay ?? m.delay;
      if (delay) await new Promise((r) => setTimeout(r, delay));
      if (b.status) return json(b.status, { error: { message: "failure echoing " + (req.headers.authorization || req.headers["x-api-key"] || "") } }, b.headers);
      const text = b.text ?? GOOD, inp = b.input ?? 200, out = b.output ?? 50;
      if (kind === "anthropic") return json(200, { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: b.refusal ? "refusal" : "end_turn",
        content: b.refusal ? [] : [{ type: "text", text }], usage: { input_tokens: inp, output_tokens: out } });
      if (kind === "gemini") return json(200, { candidates: [{ content: { parts: b.safety ? [] : [{ text }] }, finishReason: b.safety ? "SAFETY" : "STOP" }],
        usageMetadata: { promptTokenCount: inp, candidatesTokenCount: out } });
      return json(200, { model: "mock-oa", choices: [{ message: { content: b.noText ? null : text }, finish_reason: "stop" }],
        usage: { prompt_tokens: inp, completion_tokens: out, ...(b.cost !== undefined && { cost: b.cost }) } });
    });
  });
  return m;
}

module.exports = async function ai(origin, token, db) {
  async function call(method, path, body, status = method === "POST" ? 201 : 200, raw = false) {
    const r = await fetch(origin + "/api/" + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    });
    const text = await r.text();
    assert.equal(r.status, status, method + " " + path + " " + text.slice(0, 300));
    return raw ? text : JSON.parse(text);
  }
  const get = (p) => call("GET", p);
  const post = (p, b = {}, s) => call("POST", p, b, s);
  const setting = (key, value) => call("PATCH", "settings", { key, value });
  const providers = async () => Object.fromEntries((await get("ai/providers")).providers.map((p) => [p.id, p]));
  const briefing = () => post("ai/district/Surkhet/summary");

  const mocks = { anthropic: mockServer("anthropic"), "openai-compatible": mockServer("openai-compatible"), gemini: mockServer("gemini"), race: mockServer("openai-compatible") };
  for (const m of Object.values(mocks)) await new Promise((r) => m.server.listen(0, "127.0.0.1", r));
  const url = (m) => "http://127.0.0.1:" + m.server.address().port;
  process.env.AI_ALLOW_INSECURE_LOCAL = "true";
  const keys = { anth: "sk-ant-test-" + "a".repeat(30), oa: "sk-oa-test-" + "b".repeat(30), gem: "gm-test-" + "c".repeat(30), race: "sk-race-" + "d".repeat(30) };
  const base = { enabled: true, approved: true, input_usd_per_mtok: 1, output_usd_per_mtok: 2, daily_budget_usd: 1, monthly_budget_usd: 5,
    daily_request_limit: 1000, max_output_tokens: 200, timeout_ms: 2000, max_retries: 1 };
  try {
    // Enabling requires approval; the order of the fallback chain is the priority.
    await call("PUT", "ai/providers/anth", { ...base, approved: false, kind: "anthropic", base_url: url(mocks.anthropic), model: "claude-opus-5-5", api_key: keys.anth }, 400);
    await call("PUT", "ai/providers/anth", { ...base, kind: "anthropic", base_url: url(mocks.anthropic), model: "claude-opus-5-5", api_key: keys.anth, priority: 10 });
    await call("PUT", "ai/providers/oa", { ...base, kind: "openai-compatible", base_url: url(mocks["openai-compatible"]), model: "mock-oa", api_key: keys.oa, priority: 20 });
    await call("PUT", "ai/providers/gem", { ...base, kind: "gemini", base_url: url(mocks.gemini), model: "gemini-mock", api_key: keys.gem, priority: 30 });
    await call("PUT", "ai/providers/nokey", { ...base, enabled: false, kind: "gemini", base_url: url(mocks.gemini), model: "gemini-mock" });
    let ps = await providers();
    assert.equal(ps.nokey.status, "Not Configured");
    assert.equal(ps.anth.status, "Budget Exhausted", "zero-cost mode is on by default");
    assert.match(ps.anth.reason, /zero-cost/);
    const listing = await call("GET", "ai/providers", undefined, 200, true);
    for (const k of Object.values(keys)) assert.ok(!listing.includes(k), "keys never returned");

    // 1. Zero-cost mode (default): no potentially billable request; local rule-based text.
    await setting("ai.enabled", true);
    let r = await briefing();
    assert.equal(r.ai.used, false);
    assert.equal(r.ai.method, "local");
    assert.ok(r.ai.text.length > 20, "local text is returned");
    assert.equal(mocks.anthropic.calls + mocks["openai-compatible"].calls + mocks.gemini.calls, 0);
    // A confirmed no-charge provider with zero prices may run in zero-cost mode.
    await call("PUT", "ai/providers/gem", { ...base, kind: "gemini", base_url: url(mocks.gemini), model: "gemini-mock", input_usd_per_mtok: 0, output_usd_per_mtok: 0, no_charge: true, priority: 30 });
    r = await briefing();
    assert.equal(r.ai.used, true);
    assert.equal(r.ai.provider, "gem");
    assert.equal(r.ai.cost_usd, 0);
    assert.deepEqual(r.ai.attempts.map((a) => a.outcome), ["blocked", "blocked", "ok"]);
    // Zero prices without the no-charge confirmation are refused as misconfigured.
    await call("PUT", "ai/providers/gem", { ...base, kind: "gemini", base_url: url(mocks.gemini), model: "gemini-mock", input_usd_per_mtok: 0, output_usd_per_mtok: 0, no_charge: false, priority: 30 });
    assert.equal((await providers()).gem.status, "Not Configured");
    await call("PUT", "ai/providers/gem", { ...base, kind: "gemini", base_url: url(mocks.gemini), model: "gemini-mock", priority: 30 });

    // 2. Fallback chain: Anthropic 500 (retried once), OpenAI-compatible 429, Gemini succeeds.
    await setting("ai.zero_cost_mode", false);
    mocks.anthropic.plan = [{ status: 500 }, { status: 500 }];
    mocks["openai-compatible"].plan = [{ status: 429, headers: { "retry-after": "120" } }];
    const before = { a: mocks.anthropic.calls, o: mocks["openai-compatible"].calls };
    r = await briefing();
    assert.equal(r.ai.used, true);
    assert.equal(r.ai.provider, "gem");
    assert.deepEqual(r.ai.attempts.map((a) => a.provider + ":" + a.outcome), ["anth:error", "oa:error", "gem:ok"]);
    assert.equal(mocks.anthropic.calls - before.a, 2, "one bounded retry on a server error");
    assert.equal(mocks["openai-compatible"].calls - before.o, 1, "a rate limit is not retried");
    assert.equal(r.ai.cost_basis, "calculated");
    assert.equal(r.ai.cost_usd, (200 * 1 + 50 * 2) / 1e6);
    ps = await providers();
    assert.equal(ps.oa.status, "Rate Limited");
    assert.equal(ps.anth.consecutive_failures, 1);
    // A rate-limited provider is skipped without a request.
    const oaCalls = mocks["openai-compatible"].calls;
    r = await briefing();
    assert.equal(r.ai.provider, "anth");
    assert.equal(mocks["openai-compatible"].calls, oaCalls);

    // 3. Circuit breaker: three consecutive failures make a provider Unavailable; it is then skipped.
    await post("ai/providers/oa/reset");
    mocks.anthropic.plan = Array(6).fill({ status: 503 });
    for (let i = 0; i < 3; i++) await briefing();
    ps = await providers();
    assert.equal(ps.anth.status, "Unavailable");
    assert.equal(ps.anth.consecutive_failures, 3);
    const anthCalls = mocks.anthropic.calls;
    r = await briefing();
    assert.equal(mocks.anthropic.calls, anthCalls, "open circuit: no request");
    assert.match(r.ai.attempts[0].reason, /^Unavailable/);
    assert.equal(r.ai.provider, "oa");
    await post("ai/providers/anth/reset");
    mocks.anthropic.plan = [];
    assert.equal((await providers()).anth.status, "Ready");
    r = await briefing();
    assert.equal(r.ai.provider, "anth");
    assert.equal((await providers()).anth.consecutive_failures, 0, "a success closes the circuit");

    // 4. Timeout: not retried; the reservation is charged as an estimate (it may have been billed).
    await call("PATCH", "ai/providers/anth", { enabled: false });
    mocks["openai-compatible"].plan = [{ delay: 2600 }];
    const oaBefore = mocks["openai-compatible"].calls;
    r = await briefing();
    assert.equal(mocks["openai-compatible"].calls - oaBefore, 1);
    assert.equal(r.ai.attempts[0].reason, "Request timed out");
    assert.equal(r.ai.provider, "gem");
    const timeoutRow = (await db.query("SELECT * FROM ai_usage WHERE provider='oa' AND error_kind='timeout' ORDER BY id DESC LIMIT 1")).rows[0];
    assert.equal(timeoutRow.cost_basis, "estimated");
    assert.ok(Number(timeoutRow.cost_usd) > 0 && Number(timeoutRow.cost_usd) === Number(timeoutRow.reserved_usd));
    await new Promise((res) => setTimeout(res, 800)); // let the slow mock response finish

    // 5. Invalid responses fall through: empty, invented contact details, missing text, safety block, refusal.
    await call("PATCH", "ai/providers/anth", { enabled: true });
    mocks.anthropic.plan = [{ text: "   " }];
    mocks["openai-compatible"].plan = [{ text: "Call the owner on +977 9812345678 to book a demo of the software." }];
    mocks.gemini.plan = [{ safety: true }];
    r = await briefing();
    assert.equal(r.ai.used, false, "all three invalid: local fallback");
    assert.deepEqual(r.ai.attempts.map((a) => a.outcome), ["invalid", "invalid", "invalid"]);
    assert.match(r.ai.attempts[0].reason, /empty/);
    assert.match(r.ai.attempts[1].reason, /contact details/);
    assert.match(r.ai.attempts[2].reason, /refusal/);
    assert.match(r.ai.note, /Local rule-based output/);
    const invalid = (await db.query("SELECT cost_basis,input_tokens FROM ai_usage WHERE status='invalid' AND provider='oa' ORDER BY id DESC LIMIT 1")).rows[0];
    assert.equal(invalid.cost_basis, "calculated", "tokens of an invalid answer are still counted");
    assert.equal(invalid.input_tokens, 200);
    mocks.anthropic.plan = [{ refusal: true }];
    mocks["openai-compatible"].plan = [{ noText: true }];
    r = await briefing();
    assert.match(r.ai.attempts[0].reason, /refusal/);
    assert.match(r.ai.attempts[1].reason, /no text/);
    assert.equal(r.ai.provider, "gem");
    for (const id of ["anth", "oa", "gem"]) await post(`ai/providers/${id}/reset`);

    // 6. Actual (provider-reported) cost is kept apart from calculated cost.
    await call("PATCH", "ai/providers/anth", { enabled: false });
    mocks["openai-compatible"].plan = [{ cost: 0.0042 }];
    r = await briefing();
    assert.equal(r.ai.provider, "oa");
    assert.equal(r.ai.cost_basis, "provider-reported");
    assert.equal(r.ai.cost_usd, 0.0042);

    // 7. Data minimization: notes, contact details, exact address and business names stay local.
    const [lead] = (await db.query("SELECT id,name FROM leads ORDER BY created_at LIMIT 1")).rows;
    await db.query("UPDATE leads SET notes='Owner Ram: 9812345678, ram@example.org, private' WHERE id=$1", [lead.id]);
    const sentBefore = mocks["openai-compatible"].bodies.length;
    r = await post("crm/leads/" + lead.id + "/intelligence");
    assert.equal(r.ai.used, true);
    let sent = mocks["openai-compatible"].bodies.slice(sentBefore).join("");
    for (const secret of ["9812345678", "ram@example.org", "Owner Ram", lead.name]) assert.ok(!sent.includes(secret), "not sent: " + secret);
    assert.ok(!r.ai.fields.includes("name") && r.ai.fields.includes("category"));
    await setting("ai.share_business_names", true);
    await post("crm/leads/" + lead.id + "/intelligence");
    sent = mocks["openai-compatible"].bodies.at(-1);
    assert.ok(sent.includes(JSON.stringify(lead.name).slice(1, -1)), "name sent only when allowed");
    await setting("ai.share_business_names", false);

    // 8. Atomic reservation: 10 concurrent requests, budget for exactly 3 worst-case requests.
    for (const id of ["oa", "gem"]) await call("PATCH", "ai/providers/" + id, { enabled: false });
    await call("PUT", "ai/providers/race", { ...base, kind: "openai-compatible", base_url: url(mocks.race), model: "race", api_key: keys.race, priority: 5,
      input_usd_per_mtok: 0, output_usd_per_mtok: 1000, max_output_tokens: 100, daily_budget_usd: 0.35, monthly_budget_usd: 10 });
    mocks.race.delay = 300;
    mocks.race.fallback = { text: GOOD, input: 50, output: 100 };
    const results = await Promise.all(Array.from({ length: 10 }, () => briefing()));
    assert.equal(mocks.race.calls, 3, "only three requests reached the provider");
    assert.equal(results.filter((x) => x.ai.used).length, 3);
    assert.ok(results.filter((x) => !x.ai.used).every((x) => /daily budget reached/.test(x.ai.note)));
    const race = (await providers()).race;
    assert.equal(race.totals.day, 0.3);
    assert.equal(race.totals.in_flight, 0);
    assert.equal(race.status, "Budget Exhausted");
    // Token limits are enforced the same way.
    await call("PUT", "ai/providers/race", { ...base, kind: "openai-compatible", base_url: url(mocks.race), model: "race", priority: 5,
      input_usd_per_mtok: 0, output_usd_per_mtok: 1000, max_output_tokens: 100, daily_budget_usd: 5, monthly_budget_usd: 10, daily_token_limit: 400 });
    r = await briefing();
    assert.match(r.ai.note, /daily token limit reached/);
    // A reservation left by a crashed request is closed and charged as an estimate.
    await db.query("INSERT INTO ai_usage(provider,model,purpose,target,status,reserved_usd,reserved_tokens,created_at) VALUES('race','race','x','x','reserved',0.05,100,now()-interval '20 minutes')");
    await briefing();
    assert.equal((await db.query("SELECT count(*)::int AS n FROM ai_usage WHERE provider='race' AND status='reserved'")).rows[0].n, 0);
    assert.equal((await db.query("SELECT cost_basis FROM ai_usage WHERE error_kind='abandoned'")).rows[0].cost_basis, "estimated");
    await call("PATCH", "ai/providers/race", { enabled: false });

    // 9. Connection tests with synthetic data.
    const usageRows = async () => (await db.query("SELECT count(*)::int AS n FROM ai_usage")).rows[0].n;
    let n0 = await usageRows();
    for (const id of ["anth", "oa", "gem"]) {
      const t = await post(`ai/providers/${id}/test`, { mode: "auth" });
      assert.equal(t.ok, true, id + " " + t.message);
      assert.equal(t.billable, false);
    }
    assert.equal(await usageRows(), n0, "the connection check generates no tokens");
    assert.equal(mocks.anthropic.auth, 1, "Anthropic model lookup via the SDK");
    mocks["openai-compatible"].authStatus = 401;
    const bad = await post("ai/providers/oa/test", { mode: "auth" });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /401/);
    assert.ok(!JSON.stringify(bad).includes(keys.oa), "provider error bodies are not passed on");
    mocks["openai-compatible"].authStatus = 200;
    await setting("ai.zero_cost_mode", true);
    let gen = await post("ai/providers/oa/test", { mode: "generate" });
    assert.equal(gen.ok, false);
    assert.match(gen.message, /zero-cost/);
    await setting("ai.zero_cost_mode", false);
    const synth = mocks["openai-compatible"].bodies.length;
    gen = await post("ai/providers/oa/test", { mode: "generate" });
    assert.equal(gen.ok, true, gen.message);
    assert.ok(mocks["openai-compatible"].bodies[synth].includes("Synthetic"));
    assert.equal((await db.query("SELECT purpose FROM ai_usage ORDER BY id DESC LIMIT 1")).rows[0].purpose, "connection-test");
    assert.ok((await providers()).oa.last_test_ok);

    // 10. Dashboard management: order, enable/disable; usage by day and month with cost bases.
    await post("ai/providers/order", { ids: ["gem", "oa", "anth"] });
    ps = await providers();
    assert.deepEqual([ps.gem.priority, ps.oa.priority, ps.anth.priority], [10, 20, 30]);
    await call("PATCH", "ai/providers/gem", { approved: false });
    assert.equal((await providers()).gem.enabled, false, "withdrawing approval disables the provider");
    await call("PATCH", "ai/providers/gem", { enabled: true }, 400);
    const usage = await get("ai/usage");
    assert.ok(usage.monthly.length >= 1 && usage.daily.length >= 1);
    const totalsBy = (k) => usage.daily.reduce((s, x) => s + x[k], 0);
    assert.ok(totalsBy("cost_calculated_usd") > 0 && totalsBy("cost_estimated_usd") > 0 && totalsBy("cost_reported_usd") > 0);
    const usageText = await call("GET", "ai/usage", undefined, 200, true);
    const stored = (await db.query("SELECT string_agg(coalesce(error,''),' ') AS e FROM ai_usage")).rows[0].e;
    for (const k of Object.values(keys)) assert.ok(!usageText.includes(k) && !stored.includes(k), "keys never stored or returned with usage");

    // 11. A changed APP_SECRET makes stored keys unusable: reported, not crashed on.
    const secret = process.env.APP_SECRET;
    process.env.APP_SECRET = "x".repeat(64);
    try {
      ps = await providers();
      assert.equal(ps.oa.status, "Not Configured");
      assert.match(ps.oa.reason, /APP_SECRET/);
    } finally {
      process.env.APP_SECRET = secret;
    }
    console.log("AI providers: priority fallback, zero-cost mode, atomic budgets, token limits, retries, timeouts, circuit breaker, validation, minimization, connection tests and cost bases passed (mocks)");
  } finally {
    for (const m of Object.values(mocks)) m.server.close();
    await setting("ai.enabled", false);
    await setting("ai.zero_cost_mode", true);
    delete process.env.AI_ALLOW_INSECURE_LOCAL;
  }
};
