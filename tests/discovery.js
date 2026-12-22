const assert = require("node:assert/strict");
const { writeFileSync } = require("node:fs");
const { digest } = require("../dist/security");
const { setTimeout: pause } = require("node:timers/promises");
module.exports = async function discovery(request, db, existing) {
  const options = await request("discovery/options");
  assert.equal(options.locations.length, 753);
  assert.equal(new Set(options.locations.map((p) => p.district)).size, 77);
  const place = options.locations.find((p) => p.municipality === "Pokhara");
  const filters = {
    ...place,
    categories: ["Hotel", "Resort", "Lodge", "Homestay", "Guesthouse"],
    provider: "sandbox",
  };
  async function wait(id, state) {
    for (let i = 0; i < 120; i++) {
      const job = await request("discovery/" + id);
      if (job.state === state) return job;
      if (job.state === "failed") assert.fail(JSON.stringify(job));
      await pause(80);
    }
    assert.fail("timeout waiting for " + state);
  }
  await request("discovery", { ...filters, district: "unknown" }, 400);
  await request("discovery", { ...filters, provider: "missing" }, 400);
  const cancelled = await request("discovery", filters);
  await wait(cancelled.id, "running");
  await request("discovery/" + cancelled.id + "/cancel", {});
  const job = await request("discovery", filters);
  await wait(job.id, "completed");
  assert.equal((await request("discovery/" + cancelled.id)).state, "cancelled");
  const url = "discovery/" + job.id;
  const first = await request(url + "/results");
  const second = await request(url + "/results?page=2");
  assert.equal(first.total, 26);
  assert.equal(first.rows.length, 10);
  assert.equal(
    new Set([...first.rows, ...second.rows].map((r) => r.id)).size,
    20,
  );
  const branches = (
    await request(url + "/results?q=Demo%20Hotel%201&category=Hotel")
  ).rows.filter((r) => r.name === "Demo Hotel 1");
  assert.equal(branches.length, 2);
  assert.equal(branches[0].sources.length, 2);
  const ids = branches.map((r) => r.id);
  await request("discovery/" + cancelled.id + "/import", { ids }, 400);
  await request(url + "/import", { ids });
  await request(url + "/import", { ids }, 400);
  assert.equal((await request("leads")).length, 3);
  assert.equal((await request("campaigns"))[0].members.length, 0);
  const row = {
    name: existing.name,
    city: existing.city,
    address: existing.address,
    province: place.province,
    district: place.district,
    category: "Hotel",
    source: "https://directory.example/test",
    verification: "source-confirmed",
    publicBusinessOnly: true,
    email: "hotel@example.org",
  };
  const raw = JSON.stringify([row]);
  writeFileSync(process.env.DISCOVERY_DIR + "/fixture.json", raw);
  await db.query(
    "INSERT INTO discovery_providers VALUES('fixture','dataset','https://directory.example/terms',$1,current_date,true,3)",
    [digest(raw)],
  );
  const feed = {
    provider: "fixture",
    custom: "pokhara",
    categories: ["Hotel"],
  };
  const a = await request("discovery", feed);
  await wait(a.id, "completed");
  const [result] = (await request("discovery/" + a.id + "/results")).rows;
  assert.equal(result.phone, null);
  await db.query(
    "UPDATE discovery_providers SET enabled=false WHERE id='fixture'",
  );
  await request("discovery/" + a.id + "/import", { ids: [result.id] }, 400);
  await db.query(
    "UPDATE discovery_providers SET enabled=true WHERE id='fixture'",
  );
  const imported = await request("discovery/" + a.id + "/import", {
    ids: [result.id],
  });
  assert.deepEqual(imported.imported, [existing.id]);
  assert.equal(
    (await request("leads")).find((v) => v.id === existing.id).email,
    "revoked",
  );
  assert.equal(
    (
      await db.query("SELECT * FROM lead_sources WHERE lead_id=$1", [
        existing.id,
      ])
    ).rowCount,
    2,
  );
  assert.equal(
    (
      await db.query("SELECT * FROM business_contacts WHERE lead_id=$1", [
        existing.id,
      ])
    ).rowCount,
    1,
  );
  writeFileSync(process.env.DISCOVERY_DIR + "/fixture.json", "[]");
  const bad = await request("discovery", feed);
  assert.equal((await wait(bad.id, "failed")).attempts, 3);
  await db.query(
    "UPDATE discovery_providers SET daily_limit=2 WHERE id='fixture'",
  );
  await request("discovery", feed, 429);
  await require("./osm-workflow")(request, db, wait);
  await require("./geofabrik-workflow")(request, db, wait);
  const rss = process.memoryUsage.rss() / 1048576;
  console.log("API + worker + tests RSS MiB", rss);
  assert.ok(rss < 768);
};
