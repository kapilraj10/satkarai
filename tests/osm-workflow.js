const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
module.exports = async function checkOsm(request, db, wait) {
  const search = {
    provider: "osm-nepal",
    province: "Karnali Pradesh",
    district: "Surkhet",
    categories: ["Hotel"],
  };
  const http = global.fetch;
  const endpoint = "https://osm.example/interpreter";
  let calls = 0;
  // Only the local test proxy may use a real socket.
  global.fetch = async (url, options) => {
    if (String(url).startsWith("http://127.0.0.1:" + (process.env.TEST_WEB_PORT || 33123) + "/"))
      return http(url, options);
    assert.equal(String(url), endpoint);
    calls++;
    const tags = {
      name: "Synthetic Surkhet Hotel",
      tourism: "hotel",
      "addr:city": "Birendranagar",
      phone: "private",
    };
    const item = { type: "node", id: 22, lat: 28.6, lon: 81.62, tags };
    return Response.json({ elements: [item, { ...item, id: 23 }] });
  };
  try {
    await request("discovery", search, 400);
    execFileSync("node", [
      "dist/osm-register.js",
      "--approve",
      "2099-01-01",
      "1",
    ]);
    await request("discovery", { ...search, district: undefined }, 400);
    const { id } = await request("discovery", search);
    await wait(id, "completed");
    const items = await request("discovery/" + id + "/results");
    assert.equal(items.total, 1);
    const [r] = items.rows;
    assert.equal(r.sources.length, 2);
    assert.equal(r.phone, null);
    assert.equal(r.email, null);
    assert.equal(r.lead_id, null);
    assert.equal(
      (
        await db.query(
          "SELECT requests FROM provider_usage WHERE provider='osm-nepal'",
        )
      ).rows[0].requests,
      1,
    );
    await request("discovery", search, 429);
    await db.query(
      "UPDATE discovery_providers SET valid_until=current_date-1 WHERE id='osm-nepal'",
    );
    await request("discovery/" + id + "/import", { ids: [r.id] }, 400);
    assert.equal(calls, 1);
    console.log(
      "OSM worker approval, staging, quotas and expiry passed (mock)",
    );
  } finally {
    global.fetch = http;
  }
};
