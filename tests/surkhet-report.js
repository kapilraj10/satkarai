// Read only the small projected point sample from surkhet-offline.py.
const { readFileSync } = require("node:fs");
const { normalize, terms } = require("../dist/osm");
const { categories } = require("../dist/providers");
process.env.PUBLIC_SOURCE_HOSTS = "www.openstreetmap.org";
const data = JSON.parse(readFileSync(0, "utf8"));
const rows = normalize(data, {
  provider: "osm-nepal",
  province: "Karnali Pradesh",
  district: "Surkhet",
  categories,
});
console.log(
  "Offline Geofabrik sample · © OpenStreetMap contributors · ODbL 1.0 · " +
    terms,
);
console.table(
  rows.map(({ name, category, source }) => ({ name, category, source })),
);
