const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdirSync, writeFileSync } = require("node:fs");
// Synthetic district output in the geo/surkhet.py format. Loaded with the real
// geo/load.py so the Python loader, schema and API are exercised together.
const sha = (t) => createHash("sha256").update(t).digest("hex");
const python = process.env.GEO_PYTHON || "python3";
function fixture(dir, rows, snapshot) {
  mkdirSync(dir, { recursive: true });
  const munis = [
    "Barahtal", "Bheriganga", "Birendranagar", "Chaukune", "Chingad",
    "Gurbhakot", "Lekbeshi", "Panchpuri", "Simta",
  ];
  const square = (x, y) => ({
    type: "Polygon",
    coordinates: [[[x, y], [x + 0.1, y], [x + 0.1, y + 0.1], [x, y + 0.1], [x, y]]],
  });
  const feature = (id, name, level, i) => ({
    type: "Feature",
    geometry: square(81 + i * 0.1, 28.4),
    properties: { id, name, osm_name: name, admin_level: level, version: 1,
      bounds: [81 + i * 0.1, 28.4, 81.1 + i * 0.1, 28.5] },
  });
  const files = {
    "surkhet-boundary.geojson": JSON.stringify({
      type: "FeatureCollection",
      features: [feature(4586369, "Surkhet", "6", 0),
        ...munis.map((m, i) => feature(10488776 + i, m, "7", i))],
    }) + "\n",
    "surkhet-properties.ndjson": rows.map((r) => JSON.stringify(r) + "\n").join(""),
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(dir + "/" + name, text);
  writeFileSync(dir + "/surkhet-manifest.json", JSON.stringify({
    province: "Karnali Pradesh", district: "Surkhet", slug: "surkhet", relation: 4586369,
    categories: ["Cafe", "Guesthouse", "Homestay", "Hotel", "Lodge", "Resort"],
    source_url: "https://download.geofabrik.de/asia/nepal-latest.osm.pbf",
    md5: "0".repeat(32), sha256: sha(snapshot), pbf_bytes: 1, snapshot,
    attribution: "© OpenStreetMap contributors, ODbL 1.0, via Geofabrik",
    files: Object.fromEntries(Object.entries(files).map(([n, t]) => [n, sha(t)])),
    results: rows.length, by_category: {}, seconds: 1, peak_rss_mib: 1,
  }));
  return dir;
}
const load = (dir, ...flags) =>
  JSON.parse(execFileSync(python, ["geo/load.py", dir, ...flags], { encoding: "utf8" }));

module.exports = async function checkGeofabrik(request, db, wait) {
  const base = {
    province: "Karnali Pradesh", district: "Surkhet",
    provider: "geofabrik-nepal", categories: ["Hotel", "Lodge"],
  };
  const row = (osm_type, osm_id, name, address, category, municipality) => ({
    osm_type, osm_id, name, address, category, municipality,
    longitude: 81.62, latitude: 28.6,
  });
  const rows = [
    row("node", 901, "Fixture Surkhet Hotel", "Fixture Road 1", "Hotel", "Birendranagar"),
    row("node", 902, "Fixture Surkhet Hotel", "Fixture Road 1", "Hotel", "Birendranagar"),
    row("way", 903, "Fixture Lodge", null, "Lodge", "Gurbhakot"),
    row("node", 904, "Fixture Cafe", null, "Cafe", "Birendranagar"),
  ];
  const earlier = (await request("discovery")).find((j) => j.provider === "osm-nepal");
  assert.ok(earlier, "OSM workflow leaves an earlier live sample");

  // Nothing is offered or searchable before a version is activated.
  assert.ok(!(await request("discovery/options")).providers.some((p) => p.kind === "geofabrik"));
  await request("discovery", base, 400);

  const dir = process.env.DISCOVERY_DIR + "/geo";
  const v1 = fixture(dir + "/v1", rows, "2026-12-20T21:21:20Z");
  assert.equal(load(v1, "--dry-run").status, "dry-run");
  assert.equal((await db.query("SELECT count(*)::int n FROM geo_versions")).rows[0].n, 0);
  const first = load(v1);
  assert.equal(first.status, "activated");
  assert.equal(first.added, 4);
  assert.equal(load(v1).status, "unchanged");
  // A tampered output file is rejected before touching the database.
  writeFileSync(v1 + "/surkhet-properties.ndjson", "");
  assert.throws(() => load(v1), /manifest hash/);

  const provider = (await request("discovery/options")).providers.find((p) => p.kind === "geofabrik");
  // Datasets are listed per district, with the categories each one actually processed.
  assert.deepEqual(provider.datasets.map((d) => [d.district, d.version]), [["Surkhet", first.version]]);
  assert.ok(!provider.datasets[0].categories.includes("Restaurant"));
  await request("discovery", { ...base, district: "Kaski" }, 400);
  await request("discovery", { ...base, district: undefined }, 400);
  await request("discovery", { ...base, categories: ["Restaurant"] }, 400);

  const job = await request("discovery", base);
  assert.equal(job.dataset_version, first.version);
  const done = await wait(job.id, "completed");
  assert.equal(done.match_count, 2);
  assert.equal(done.current_dataset, true);
  const items = await request("discovery/" + job.id + "/results");
  assert.equal(items.total, 2);
  const hotel = items.rows.find((r) => r.name === "Fixture Surkhet Hotel");
  assert.deepEqual(hotel.sources, [
    "https://www.openstreetmap.org/node/901",
    "https://www.openstreetmap.org/node/902",
  ]);
  assert.equal(hotel.city, "Birendranagar");
  assert.equal(hotel.verification, "unverified");
  assert.equal(hotel.email, null);
  assert.equal(hotel.phone, null);
  assert.equal(hotel.lead_id, null, "nothing is imported automatically");
  const lodge = items.rows.find((r) => r.name === "Fixture Lodge");
  assert.match(lodge.address, /^Map pin 28\.6/);
  assert.equal(lodge.city, "Gurbhakot");

  const dining = await request("discovery", { ...base, categories: ["Cafe"] });
  assert.equal((await wait(dining.id, "completed")).match_count, 1);

  const before = (await request("leads")).length;
  const { imported } = await request("discovery/" + job.id + "/import", { ids: [hotel.id] });
  await request("discovery/" + job.id + "/import", { ids: [hotel.id] }, 400);
  assert.equal((await request("leads")).length, before + 1);
  const sources = (await db.query(
    "SELECT url,provider,dataset_version,longitude FROM lead_sources WHERE lead_id=$1 ORDER BY url",
    [imported[0]],
  )).rows;
  assert.equal(sources.length, 2);
  assert.ok(sources.every((s) => s.dataset_version === first.version && s.provider === "geofabrik-nepal"));
  assert.equal((await db.query(
    "SELECT count(*)::int n FROM campaign_leads WHERE lead_id=$1", [imported[0]],
  )).rows[0].n, 0);
  assert.equal((await db.query(
    "SELECT count(*)::int n FROM business_contacts WHERE lead_id=$1", [imported[0]],
  )).rows[0].n, 0);
  assert.equal((await db.query(
    "SELECT count(*)::int n FROM provider_usage WHERE provider='geofabrik-nepal'",
  )).rows[0].n, 0, "offline lookups use no network quota");

  // A newer snapshot becomes current; earlier jobs keep their version and are labelled older.
  const v2 = fixture(dir + "/v2", [...rows.slice(0, 3), row("node", 905, "Fixture Homestay", null, "Homestay", "Simta")],
    "2026-12-21T21:21:20Z");
  const second = load(v2);
  assert.equal(second.status, "activated");
  assert.equal(second.previous, first.version);
  assert.deepEqual([second.added, second.removed, second.changed], [1, 1, 0]);
  const history = await request("discovery");
  const old = history.find((j) => j.id === job.id);
  assert.equal(old.dataset_version, first.version);
  assert.equal(old.current_dataset, false);
  const sample = history.find((j) => j.id === earlier.id);
  assert.equal(sample.dataset_version, null);
  assert.notEqual(sample.current_dataset, true, "live sample is never the current dataset");
  assert.equal((await request("discovery/" + job.id + "/results")).total, 2);
  assert.deepEqual(
    (await db.query("SELECT status FROM geo_history ORDER BY id")).rows.map((r) => r.status),
    ["activated", "unchanged", "activated"],
  );
  console.log("Geofabrik load, search, dedup, review, attribution and versioning passed");
};
