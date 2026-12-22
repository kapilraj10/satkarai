const test = require("node:test");
const assert = require("node:assert/strict");
const { lookup } = require("../dist/providers");
const { configuration, terms, publicServer, query } = require("../dist/osm");
const place = {
  province: "Karnali Pradesh",
  district: "Surkhet",
  municipality: "Birendranagar",
};
const f = { ...place, provider: "osm-nepal", categories: ["Hotel", "Resort"] };
const tags = {
  name: "Test Hotel",
  tourism: "hotel",
  "addr:city": place.municipality,
  phone: "private",
  email: "private@example.org",
};
const way = { type: "way", id: 100, center: { lat: 28.6, lon: 81.62 }, tags };
test("OSM approval, scope, attribution, privacy and limits", async (t) => {
  process.env.OSM_OVERPASS_URL = publicServer;
  process.env.OSM_LIVE = "true";
  process.env.PUBLIC_SOURCE_HOSTS = "www.openstreetmap.org";
  assert.equal(configuration(), undefined);
  process.env.OSM_OVERPASS_URL = "https://approved.example/interpreter";
  const provider = {
    id: f.provider,
    kind: "osm",
    terms,
    approval: configuration().approval,
  };
  const other = { type: "node", id: 200, ...way.center, tags };
  let response = () =>
    Response.json({
      elements: [
        way,
        other,
        { ...way, id: 101, tags: { ...tags, access: "private" } },
        { ...way, id: 102, tags: { ...tags, "addr:city": "Other" } },
      ],
    });
  const remote = t.mock.method(global, "fetch", async (url, init) => {
    assert.equal(url.href, process.env.OSM_OVERPASS_URL);
    assert.equal(init.redirect, "error");
    assert.ok(init.body.get("data").includes("area(3604586369)->.district;"));
    assert.match(init.body.get("data"), /out center 10;/);
    return response();
  });
  const load = () => lookup(f, [place], provider);
  process.env.OSM_LIVE = "false";
  await assert.rejects(load());
  process.env.OSM_LIVE = "true";
  await assert.rejects(lookup(f, [place], { ...provider, approval: "wrong" }));
  await assert.rejects(lookup(f, [], provider));
  assert.throws(() => query({ ...f, district: 'Surkhet";out;' }));
  assert.equal(remote.mock.callCount(), 0);
  const rows = await load();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].verification, "unverified");
  assert.equal(rows[0].email, undefined);
  assert.equal(rows[0].phone, undefined);
  assert.deepEqual(rows[0].sources, [
    "https://www.openstreetmap.org/way/100",
    "https://www.openstreetmap.org/node/200",
  ]);
  for (const invalid of [
    { elements: [way], remark: "timeout" },
    { elements: Array(11).fill(way) },
  ]) {
    response = () => Response.json(invalid);
    await assert.rejects(load());
  }
  response = () => new Response(" ".repeat(2000001));
  await assert.rejects(load(), /size/);
  response = () => new Response("", { status: 429 });
  await assert.rejects(load());
});
test("manual Surkhet request encodes one bounded query, reports failure and never retries", async (t) => {
  const { requestOsm } = require("../dist/osm");
  const transport = t.mock.method(global, "fetch", async (url, options) => {
    assert.equal(options.method, "GET");
    assert.equal(options.body, undefined);
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(
      url.searchParams.get("data"),
      `[out:json][timeout:6][maxsize:33554432];
area(3604586369)->.district;
nwr(area.district)["tourism"~"^(hotel|resort)$"]["name"]["access"!="private"];
out center 10;`,
    );
    return new Response("", { status: 502, statusText: "Bad Gateway" });
  });
  await assert.rejects(
    requestOsm(new URL(publicServer), f),
    /HTTP 502 Bad Gateway/,
  );
  assert.equal(transport.mock.callCount(), 1);
  assert.match(query({ ...f, district: "Kaski" }), /Kaski/);
});
test("provider diagnostics keep sensitive response text out of job errors", () => {
  const { providerFailure, ProviderHttpError } = require("../dist/response");
  assert.equal(
    providerFailure(new ProviderHttpError(502, "internal info")),
    "Provider HTTP 502",
  );
  assert.equal(
    providerFailure(new DOMException("internal info", "TimeoutError")),
    "Provider request timed out",
  );
  assert.equal(
    providerFailure(new Error("private details")),
    "Provider unavailable or invalid input",
  );
});
