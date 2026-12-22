// Exercise the migration against populated Phase 1 tables in a rolled-back transaction.
const { Client } = require("pg");
const { readFileSync } = require("node:fs");
const assert = require("node:assert/strict");
async function upgrade() {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    await c.query("BEGIN");
    await c.query(readFileSync("db/001.sql", "utf8"));
    await c.query(`INSERT INTO users(email,password_hash,role) VALUES ('test@example.org','fixture','sales');
 INSERT INTO leads(name,city,address,source) VALUES ('Test','City','Lane','https://directory.example/test');
 INSERT INTO consent_events(lead_id,channel,purpose,decision,evidence,actor)
 SELECT leads.id,'email','sales','revoked','ref',users.id FROM leads CROSS JOIN users;
 INSERT INTO audit(actor,action,target) SELECT id,'test','fixture' FROM users;`);
    await c.query(readFileSync("db/002_discovery.sql", "utf8"));
    assert.equal(
      (await c.query("SELECT * FROM audit WHERE action='test'")).rowCount,
      1,
    );
    assert.equal(
      (
        await c.query(
          "SELECT * FROM leads l JOIN consent_events e ON l.id=e.lead_id JOIN lead_sources s ON s.lead_id=l.id WHERE e.decision='revoked' AND s.url=l.source",
        )
      ).rowCount,
      1,
    );
    console.log("Phase 1 migration preservation passed");
  } finally {
    await c.query("ROLLBACK");
    await c.end();
  }
}
upgrade().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
