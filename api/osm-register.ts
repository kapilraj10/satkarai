import { Client } from "pg";
import { z } from "zod";
import { configuration, terms } from "./osm";

// Operator-only. No HTTP requests or database mutations without the explicit flag.
async function register() {
  const config = configuration();
  const [flag, until, limit] = process.argv.slice(2);
  if (!config || flag !== "--approve")
    throw Error(
      "Check OSM_LIVE, OSM_OVERPASS_URL, PUBLIC_SOURCE_HOSTS and --approve",
    );
  const expiry = z.iso.date().parse(until);
  const quota = z.coerce.number().int().min(1).max(10).parse(limit);
  const db = new Client({
    connectionString: z.string().url().parse(process.env.DATABASE_URL),
  });
  await db.connect();
  try {
    const saved = await db.query(
      `INSERT INTO discovery_providers(id,kind,terms,approval,valid_until,enabled,daily_limit)
 SELECT 'osm-nepal','osm',$1,$2,$3::date,true,$4 WHERE $3::date>=current_date
 ON CONFLICT(id) DO UPDATE SET approval=excluded.approval,terms=excluded.terms,valid_until=excluded.valid_until,
 enabled=true,daily_limit=excluded.daily_limit WHERE discovery_providers.kind='osm'`,
      [terms, config.approval, expiry, quota],
    );
    if (!saved.rowCount) throw Error("Expired or reserved provider ID");
    console.log(
      "Approved osm-nepal through",
      expiry,
      "with daily limit",
      quota,
    );
  } finally {
    await db.end();
  }
}
register().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
