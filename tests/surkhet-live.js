// Manual, one-request smoke test only. No scheduler, database, jobs or retries.
const { requestOsm, publicServer, terms } = require("../dist/osm");
const { categories } = require("../dist/providers");
async function smoke() {
  if (
    process.env.OSM_ONE_TIME_TEST !== "surkhet-10" ||
    process.argv[2] !== "--approved"
  )
    throw Error("Explicit one-time Surkhet approval required");
  process.env.PUBLIC_SOURCE_HOSTS = "www.openstreetmap.org";
  const filters = {
    provider: "osm-nepal",
    province: "Karnali Pradesh",
    district: "Surkhet",
    categories,
  };
  const start = performance.now();
  console.log(new Date().toISOString(), "GET", publicServer);
  const rows = await requestOsm(
    new URL(publicServer),
    filters,
    console.log,
  ).finally(() =>
    console.log("Request duration ms", Math.round(performance.now() - start)),
  );
  console.log("© OpenStreetMap contributors · ODbL 1.0 · " + terms);
  console.log("Unverified features returned:", rows.length);
  console.table(
    rows.map(({ name, category, source }) => ({ name, category, source })),
  );
}
smoke().catch((e) => {
  console.error(
    "Surkhet check failed:",
    e.name === "ZodError" ? "Unexpected provider result" : e.message,
  );
  if (e.cause?.code) console.error("Network code", e.cause.code);
  process.exitCode = 1;
});
