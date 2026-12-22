const test = require("node:test");
const assert = require("node:assert/strict");
const { lookup } = require("../dist/providers");
const { digest } = require("../dist/security");
test("licensed HTTP adapter uses pinned approval, local mock and public fields only", async (t) => {
  const endpoint = "https://api.example/search";
  process.env.DISCOVERY_SEARCH_URL = endpoint;
  process.env.DISCOVERY_SEARCH_TOKEN = "sandbox-only";
  process.env.PUBLIC_SOURCE_HOSTS = "directory.example";
  const provider = {
    id: "fixture",
    kind: "licensed-search",
    terms: "https://api.example/terms",
  };
  const f = { provider: "fixture", custom: "pokhara", categories: ["Hotel"] };
  const row = {
    name: "Demo",
    city: "Pokhara",
    address: "Lane 1",
    district: "Kaski",
    province: "Gandaki Pradesh",
    category: "Hotel",
    verification: "unverified",
    publicBusinessOnly: true,
    source: "https://directory.example/p",
  };
  let rows = [row];
  const mock = t.mock.method(global, "fetch", async (url, init) => {
    assert.equal(url.href, endpoint);
    assert.equal(init.redirect, "error");
    return Response.json(rows);
  });
  await assert.rejects(lookup(f, [], provider));
  assert.equal(mock.mock.callCount(), 0);
  provider.approval = digest(
    JSON.stringify([provider.id, provider.terms, endpoint]),
  );
  const [found] = await lookup(f, [], provider);
  assert.equal(found.email, undefined);
  rows = [{ ...row, personalEmail: "private@example.org" }];
  await assert.rejects(lookup(f, [], provider));
  rows = [{ ...row, publicBusinessOnly: false }];
  await assert.rejects(lookup(f, [], provider));
  rows = [{ ...row, source: "https://other.example/a" }];
  await assert.rejects(lookup(f, [], provider));
});
