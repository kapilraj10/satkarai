const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { start } = require("../dist/main");
const { Client } = require("pg");
test("hotel discovery through the web proxy", async (t) => {
  assert.equal(
    process.env.PUBLIC_SOURCE_HOSTS,
    "directory.example,www.openstreetmap.org",
  );
  const app = await start();
  t.after(() => app.close());
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  t.after(() => db.end());
  const origin = "http://127.0.0.1:" + (process.env.TEST_WEB_PORT || 33123);
  assert.match(await (await fetch(origin)).text(), /Sign in/);
  let token = "";
  async function request(path, body, status = body ? 201 : 200) {
    const r = await fetch(origin + "/api/" + path, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await r.text();
    assert.equal(r.status, status, path + " " + result);
    return JSON.parse(result);
  }
  await request("health");
  await request("leads", undefined, 401);
  const data = {
    name: "Hotel Lake",
    city: "Pokhara",
    address: "Lane 1",
    source: "https://directory.example/hotel?utm_source=x",
  };
  for (const role of ["viewer", "sales", "admin"]) {
    const email = role + "@example.org",
      password = "test-password-123";
    execFileSync("node", ["dist/user.js", email, role], { input: password });
    token = (await request("login", { email, password })).token;
    if (role === "viewer") {
      await request("leads", data, 403);
      for (const path of [
        "discovery",
        "discovery/" + require("crypto").randomUUID() + "/import",
        "discovery/" + require("crypto").randomUUID() + "/cancel",
      ])
        await request(path, {}, 403);
      for (const path of ["settings", "users", "ai/providers", "ai/usage", "system", "monitoring/overview", "monitoring/history?range=1h", "monitoring/alerts"])
        await request(path, undefined, 403);
      for (const path of ["research/jobs", "users", "reports", "directory/leads", "coverage/review"])
        await request(path, {}, 403);
      continue;
    }
    if (role === "admin") {
      assert.ok(
        (await request("audit")).some((a) => a.action === "campaign.assign"),
      );
      await require("./platform")(origin, token, db, app);
      await require("./monitoring")(origin, token, db);
      await require("./ai")(origin, token, db);
      break;
    }
    await request("audit", undefined, 403);
    for (const path of ["system", "monitoring/overview", "monitoring/alerts"]) await request(path, undefined, 403);
    const ruleChange = await fetch(origin + "/api/monitoring/rules/cpu_high", {
      method: "PATCH", body: JSON.stringify({ enabled: false }),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    });
    assert.equal(ruleChange.status, 403, "only administrators change alert rules");
    await request(
      "leads",
      { ...data, source: "https://directory.example.evil.test/a" },
      400,
    );
    const l = await request("leads", data);
    assert.equal(l.source, "https://directory.example/hotel");
    await request("leads", { ...data, name: "Other" }, 400);
    await request(
      "leads",
      { ...data, name: " HOTEL   lake ", source: data.source + "2" },
      400,
    );
    assert.equal((await request("leads?city=Patan")).length, 0);
    assert.equal((await request("leads?city=pokhara"))[0].email, "unknown");
    const consent = "leads/" + l.id + "/consent";
    for (const decision of ["granted", "revoked"]) {
      await request(consent, { channel: "email", decision, evidence: "ref-1" });
      const [row] = await request("leads");
      assert.equal(row.email, decision);
      assert.equal(row.sms, "unknown");
    }
    assert.equal((await request(consent)).length, 2);
    await request(
      consent,
      { channel: "phone", decision: "granted", evidence: "ref" },
      400,
    );
    await request(
      "campaigns",
      { name: "Test", channel: "email", status: "active" },
      400,
    );
    const campaign = await request("campaigns", {
      name: "Test",
      channel: "sms",
    });
    const path = "campaigns/" + campaign.id + "/";
    const member = { leadId: l.id };
    await request(path + "leads", member);
    assert.deepEqual((await request("campaigns"))[0].members, [l.id]);
    await request(path + "send", {}, 404);
    await request(path + "remove", member);
    await request(path + "archive", {});
    await request(path + "leads", member, 400);
    await require("./discovery")(request, db, l);
    await request("logout", {});
    await request("leads", undefined, 401);
  }
  for (const table of ["audit", "consent_events"])
    await assert.rejects(db.query("DELETE FROM " + table), /append-only/);
});
