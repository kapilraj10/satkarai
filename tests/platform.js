// Platform endpoints, exercised as admin after the discovery and Geofabrik workflows have run.
// Uses only local data, synthetic fixtures and a loopback mock for the AI provider.
const assert = require("node:assert/strict");
const http = require("node:http");
const { execFileSync } = require("node:child_process");

module.exports = async function platform(origin, token, db, app) {
  async function call(method, path, body, status = method === "POST" ? 201 : 200, raw = false) {
    const r = await fetch(origin + "/api/" + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    });
    const text = await r.text();
    assert.equal(r.status, status, method + " " + path + " " + text.slice(0, 300));
    return raw ? { text, headers: r.headers } : JSON.parse(text);
  }
  const get = (p, s) => call("GET", p, undefined, s);
  const post = (p, b, s) => call("POST", p, b, s);
  const patch = (p, b, s) => call("PATCH", p, b, s);

  // Overview and coverage: every district is listed with an honest status.
  const overview = await get("overview");
  assert.equal(overview.counts.districts_total, 77);
  assert.equal(overview.counts.districts_processed, 1);
  assert.equal(overview.research_enabled, false, "research is disabled by default");
  const coverage = await get("coverage");
  assert.equal(coverage.length, 77);
  const by = Object.fromEntries(coverage.map((d) => [d.district, d]));
  assert.equal(by.Surkhet.status, "processed");
  assert.equal(by.Surkhet.properties, 4);
  const unsupported = coverage.filter((d) => d.status === "unsupported");
  const review = coverage.filter((d) => d.status === "needs-review");
  assert.equal(unsupported.length, 6, "districts with unmapped municipality boundaries");
  assert.ok(review.length > 0);
  assert.ok(coverage.filter((d) => d.status === "ready").length > 50);
  const csvCoverage = await call("GET", "coverage?format=csv", undefined, 200, true);
  assert.match(csvCoverage.headers.get("content-type"), /text\/csv/);
  assert.equal(csvCoverage.text.split("\r\n")[0].split(",")[0], "province");
  assert.equal(csvCoverage.headers.get("cache-control"), "no-store");

  // A review row blocks the district until an admin approves the name.
  const rd = review[0].district;
  const detail = await get("coverage/" + encodeURIComponent(rd));
  const pending = detail.municipalities.filter((m) => m.name_check === "review");
  const blocked = await post("research/jobs", { districts: [rd] });
  assert.equal(blocked.queued.length, 0);
  assert.match(blocked.skipped[0].reason, /review/);
  for (const m of pending) await post("coverage/review", { district: rd, municipality: m.municipality });
  await post("coverage/review", { district: rd, municipality: pending[0].municipality }, 400);
  assert.equal((await get("coverage")).find((d) => d.district === rd).status, "ready");

  // Research jobs: queued only for supported districts; one open job per district; controls.
  const queued = await post("research/jobs", { districts: ["Surkhet", unsupported[0].district, "Atlantis"], categories: ["Hotel"], priority: 2 });
  assert.equal(queued.queued.length, 1);
  assert.equal(queued.research_enabled, false);
  assert.deepEqual(queued.skipped.map((s) => s.district).sort(), ["Atlantis", unsupported[0].district].sort());
  const job = queued.queued[0];
  assert.equal(job.memory_limit_mb, 768);
  assert.equal((await post("research/jobs", { districts: ["Surkhet"] })).skipped[0].reason, "A research job for this district is already open");
  assert.equal((await post("research/jobs/" + job.id + "/pause", {})).state, "paused");
  assert.equal((await post("research/jobs/" + job.id + "/resume", {})).state, "queued");
  assert.equal((await post("research/jobs/" + job.id + "/cancel", {})).state, "cancelled");
  await post("research/jobs/" + job.id + "/resume", {}, 400);
  const retry = await post("research/jobs/" + job.id + "/retry", {});
  assert.notEqual(retry.id, job.id);
  await post("research/jobs/" + retry.id + "/cancel", {});
  await post("research/jobs/" + job.id + "/explode", {}, 400);
  const jobs = await get("research/jobs?district=Surkhet");
  assert.equal(jobs.total, 2);
  const status = await get("research/status");
  assert.equal(status.settings["research.enabled"], false);
  assert.equal(status.counts.cancelled, 2);

  // Schedules are created disabled unless enabled explicitly.
  await post("research/schedules", { name: "x", districts: ["Atlantis"], categories: ["Hotel"], max_results: 10, interval_hours: 24 }, 400);
  const sched = await post("research/schedules", { name: "Karnali weekly", districts: ["Surkhet", "Jumla"], categories: ["Hotel", "Lodge"], max_results: 100, interval_hours: 168 });
  assert.equal(sched.enabled, false);
  assert.equal((await patch("research/schedules/" + sched.id, { priority: 3 })).priority, 3);
  await call("DELETE", "research/schedules/" + sched.id);
  assert.equal((await get("research/schedules")).length, 0);

  // Settings: whitelisted keys and validated values only.
  await patch("settings", { key: "research.unknown", value: true }, 400);
  await patch("settings", { key: "research.memory_limit_mb", value: 4096 }, 400);
  assert.equal((await patch("settings", { key: "research.memory_limit_mb", value: 700 })).value, 700);
  await patch("settings", { key: "research.memory_limit_mb", value: 768 });

  // Business directory: processed map records with provenance; manual add to leads.
  const dir = await get("directory?district=Surkhet");
  assert.equal(dir.total, 4);
  assert.match(dir.attribution, /OpenStreetMap/);
  const linked = dir.rows.filter((r) => r.lead_id);
  assert.equal(linked.length, 2, "the imported hotel branch is linked through both sources");
  const free = (await get("directory?district=Surkhet&lead=none")).rows;
  assert.equal(free.length, 2);
  const homestay = free.find((r) => r.category === "Homestay");
  assert.ok(homestay.latitude && homestay.dataset_version && homestay.source.startsWith("https://www.openstreetmap.org/"));
  const added = await post("directory/leads", { items: [{ osm_type: homestay.osm_type, osm_id: Number(homestay.osm_id) }] });
  assert.equal(added.added.length, 1);
  assert.deepEqual((await post("directory/leads", { items: [{ osm_type: homestay.osm_type, osm_id: Number(homestay.osm_id) }] })).existing, added.added);
  await post("directory/leads", { items: [{ osm_type: "node", osm_id: 1 }] }, 400);
  const dcsv = (await call("GET", "directory?format=csv&district=Surkhet", undefined, 200, true)).text;
  assert.equal(dcsv.trim().split("\r\n").length, 5);
  assert.equal((await db.query("SELECT count(*)::int n FROM business_contacts WHERE lead_id=$1", [added.added[0]])).rows[0].n, 0);

  // CRM: new leads await review; notes, tags, review decisions, CSV with formula escaping.
  const lead = (await get("crm/leads?q=Fixture%20Homestay")).rows[0];
  assert.equal(lead.review_status, "pending");
  assert.equal(lead.dataset_version, homestay.dataset_version);
  await patch("crm/leads/" + lead.id, { tags: ["<script>"] }, 400);
  await patch("crm/leads/" + lead.id, {}, 400);
  const edited = await patch("crm/leads/" + lead.id, { notes: "=HYPERLINK(\"http://x\")", tags: ["Karnali", "karnali", "priority"] });
  assert.deepEqual(edited.tags, ["karnali", "priority"]);
  assert.equal((await post("crm/leads/" + lead.id + "/review", { decision: "approved" })).review_status, "approved");
  assert.equal((await get("crm/leads?tag=priority&review=approved")).total, 1);
  const lcsv = (await call("GET", "crm/leads?format=csv&tag=priority", undefined, 200, true)).text;
  assert.match(lcsv, /"'=HYPERLINK\(""http:\/\/x""\)"/);
  const full = await get("crm/leads/" + lead.id);
  assert.equal(full.score.method, "deterministic-v1");
  assert.ok(full.activity.some((a) => a.action === "lead.review.approved"));
  assert.ok(Array.isArray(await get("crm/duplicates")));

  // AI: deterministic output without any provider; keys encrypted; SSRF guard; budgets enforced.
  const det = await post("crm/leads/" + lead.id + "/intelligence");
  assert.equal(det.ai.used, false);
  assert.match(det.ai.note, /disabled/);
  assert.match(det.summary, /Fixture Homestay/);
  const district = await get("ai/district/Surkhet");
  assert.equal(district.opportunity.lodging, 4, "two hotel nodes, a lodge and a homestay");
  assert.equal((await get("ai/district/Jumla")).processed, false);
  let calls = 0;
  const mock = http.createServer((req, res) => {
    calls++;
    req.resume();
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "Mock briefing for the sales team." } }], usage: { prompt_tokens: 1000, completion_tokens: 100 } }));
    });
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  // The API runs in this process: allow the loopback mock and supply a throwaway key-encryption secret.
  process.env.AI_ALLOW_INSECURE_LOCAL = "true";
  process.env.APP_SECRET ||= require("node:crypto").randomBytes(32).toString("hex");
  try {
    const secret = "sk-test-" + "z".repeat(24);
    const cfg = { kind: "openai-compatible", model: "mock-1", enabled: true, approved: true, api_key: secret, input_usd_per_mtok: 1, output_usd_per_mtok: 2,
      daily_budget_usd: 0, monthly_budget_usd: 0, daily_request_limit: 2, max_output_tokens: 100 };
    for (const bad of ["https://10.0.0.5/v1", "https://localhost/v1", "http://api.example.com/v1", "https://user:pw@api.example.com/v1"])
      await call("PUT", "ai/providers/mock", { ...cfg, base_url: bad }, 400);
    const base_url = "http://127.0.0.1:" + mock.address().port;
    await call("PUT", "ai/providers/mock", { ...cfg, base_url });
    const listed = await call("GET", "ai/providers", undefined, 200, true);
    assert.ok(!listed.text.includes(secret), "keys are never returned");
    const stored = (await db.query("SELECT key_ciphertext FROM ai_providers WHERE id='mock'")).rows[0].key_ciphertext;
    assert.ok(stored.startsWith("v1.") && !stored.includes(secret));
    await patch("settings", { key: "ai.enabled", value: true });
    // Zero-cost mode is on by default and blocks this priced provider; switched off to exercise budgets.
    const zero = await post("crm/leads/" + lead.id + "/intelligence");
    assert.match(zero.ai.note, /zero-cost mode/);
    await patch("settings", { key: "ai.zero_cost_mode", value: false });
    const blocked = await post("crm/leads/" + lead.id + "/intelligence");
    assert.match(blocked.ai.note, /budget/);
    assert.equal(calls, 0, "budget is checked before any request");
    await call("PUT", "ai/providers/mock", { ...cfg, base_url, api_key: undefined, daily_budget_usd: 1, monthly_budget_usd: 5 });
    const used = await post("ai/district/Surkhet/summary");
    assert.equal(used.ai.used, true);
    assert.equal(used.ai.text, "Mock briefing for the sales team.");
    assert.equal(used.ai.cost_basis, "calculated");
    assert.equal(used.ai.cost_usd, 0.0012);
    await post("crm/leads/" + lead.id + "/intelligence");
    const limited = await post("crm/leads/" + lead.id + "/intelligence");
    assert.match(limited.ai.note, /request limit/);
    assert.equal(calls, 2);
    const usage = await get("ai/usage");
    assert.deepEqual(usage.recent.map((u) => u.status).sort(), ["blocked", "blocked", "blocked", "ok", "ok"]);
    await call("DELETE", "ai/providers/mock/key");
    await patch("settings", { key: "ai.enabled", value: false });
    await patch("settings", { key: "ai.zero_cost_mode", value: true });
  } finally {
    mock.close();
    delete process.env.AI_ALLOW_INSECURE_LOCAL;
  }

  // Sources: unfinished providers are never shown as operational; Overpass stays disabled.
  const sources = await get("sources");
  assert.equal(sources.policy.overpass_live, "disabled");
  assert.ok(sources.future.every((s) => s.status !== "operational"));
  assert.equal(sources.providers.find((p) => p.id === "geofabrik-nepal").status, "operational");
  assert.equal(sources.providers.find((p) => p.id === "sandbox").status, "test-only");

  // Monitoring: measured values are numbers; unmeasurable values are null, never zero.
  const sys = await get("system");
  assert.equal(sys.database.ok, true);
  assert.ok(sys.memory.api_rss_bytes > 0);
  for (const v of [sys.memory.container_current_bytes, sys.cpu.container_percent]) assert.ok(v === null || v > 0);
  assert.equal(sys.worker, null, "no worker heartbeat yet is reported as unavailable");

  // Activity, notifications, users.
  const activity = await get("activity?action=settings.");
  assert.ok(activity.total >= 3);
  await db.query("INSERT INTO notifications(level,title,audience) VALUES('info','Test notice','viewer')");
  assert.ok((await get("notifications")).unread >= 1);
  await post("notifications/read", {});
  assert.equal((await get("notifications")).unread, 0);
  const me = (await get("users")).find((u) => u.email === "admin@example.org");
  assert.ok(me.last_login_at);
  await patch("users/" + me.id, { role: "sales" }, 400);
  await patch("users/" + me.id, { active: false }, 400);
  await post("users", { email: "short@example.org", password: "short", role: "sales" }, 400);
  const other = await post("users", { email: "second-admin@example.org", password: "another-password-1", role: "admin" });
  const t2 = (await (await fetch(origin + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: other.email, password: "another-password-1" }) })).json()).token;
  assert.equal((await patch("users/" + other.id, { role: "viewer" })).role, "viewer");
  const revoked = await fetch(origin + "/api/overview", { headers: { Authorization: "Bearer " + t2 } });
  assert.equal(revoked.status, 401, "changing a user's role ends their sessions");

  // Reports: every kind builds; CSV export; scheduled email stays undelivered.
  const reports = await get("reports");
  assert.equal(reports.email.transport, "not-implemented");
  for (const kind of reports.kinds) {
    const run = await post("reports", { kind });
    assert.equal(run.delivery, "not-requested");
    assert.ok(Array.isArray(run.content.rows));
  }
  const coverageRun = (await get("reports")).runs.find((r) => r.kind === "district-coverage");
  assert.equal((await call("GET", "reports/" + coverageRun.id + "?format=csv", undefined, 200, true)).text.trim().split("\r\n").length, 78);
  const rs = await post("reports/schedules", { kind: "lead-pipeline", frequency: "daily", recipients: ["owner@example.org"], enabled: true });
  const { runDueReports } = require("../dist/platform");
  const { Storage } = require("../dist/main");
  assert.equal(await runDueReports(app.get(Storage)), 1);
  const scheduled = (await get("reports")).runs.find((r) => r.kind === "lead-pipeline" && r.delivery !== "not-requested");
  assert.equal(scheduled.delivery, "disabled");
  await patch("settings", { key: "reports.email_delivery_enabled", value: true });
  await db.query("UPDATE report_schedules SET next_run_at=now() WHERE id=$1", [rs.id]);
  await runDueReports(app.get(Storage));
  assert.ok((await get("reports")).runs.some((r) => r.delivery === "not-implemented"), "no email is sent: SMTP is not built");
  await patch("settings", { key: "reports.email_delivery_enabled", value: false });
  await patch("reports/schedules/" + rs.id, { enabled: false });
  // API-wide request budget per session (Redis counter); restored afterwards.
  process.env.API_RATE_LIMIT = "1";
  try {
    await get("overview", 429);
  } finally {
    delete process.env.API_RATE_LIMIT;
  }
  await get("overview");
  console.log("Platform API: coverage, research control, settings, directory, CRM, AI budgets, sources, monitoring, users and reports passed");
};
