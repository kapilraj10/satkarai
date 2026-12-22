import { Client } from "pg";
import fs from "node:fs";
import { join } from "node:path";

const directory = join(__dirname, "..", "db");
async function migrate() {
  if (!process.env.DATABASE_URL) throw Error("Missing DATABASE_URL");
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(71821)");
    await db.query(
      "CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY)",
    );
    for (const name of fs
      .readdirSync(directory)
      .filter((n) => n.endsWith(".sql"))
      .sort()) {
      const result = await db.query(
        "INSERT INTO migrations VALUES ($1) ON CONFLICT DO NOTHING",
        [name],
      );
      if (result.rowCount)
        await db.query(fs.readFileSync(join(directory, name), "utf8"));
    }
    await db.query("COMMIT");
  } finally {
    await db.end();
  }
}
migrate().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
