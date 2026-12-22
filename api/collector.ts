// Monitoring collector: one sample per monitor.interval_seconds (default 30 s) into PostgreSQL.
// Read-only: it reads procfs/sysfs, probes health endpoints and asks the docker-metrics service for
// container summaries. It never executes commands and never reaches the Docker socket itself.
// Only one collector writes at a time (session advisory lock 71825); a second one waits.
import { Pool, PoolClient } from "pg";
import { loadSettings, newState, restore, tick, Settings } from "./collect";

const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 3, connectionTimeoutMillis: 5000 });
db.on("error", () => {}); // idle client errors (database restart) are handled per query
let lock: PoolClient | null = null;
let stopping = false;

async function holdLock() {
  if (lock) return true;
  try {
    const c = await db.connect();
    c.on("error", () => { try { c.release(true); } catch {} if (lock === c) lock = null; });
    if ((await c.query("SELECT pg_try_advisory_lock(71825) AS ok")).rows[0].ok) { lock = c; return true; }
    c.release();
  } catch {}
  return false;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const state = newState();
  let settings: Settings | null = null;
  let restored = false, waiting = false;
  while (!stopping) {
    const started = Date.now();
    try { settings = await loadSettings(db); } catch {}
    const interval = (settings?.interval ?? 30) * 1000;
    if (!settings) {
      // Database unreachable before the first settings load: probe again shortly.
      await sleep(Math.min(interval, 10000));
      continue;
    }
    try {
      if (await holdLock()) {
        if (waiting) { console.log("collector: lock acquired"); waiting = false; }
        if (!restored) { await restore(db, state); restored = true; }
        const r = await tick(db, state, settings);
        if (process.env.MONITOR_LOG === "verbose") console.log(JSON.stringify({ at: new Date().toISOString(), stored: r.stored, ms: r.ms, alerts: (r as any).alerts }));
      } else if (!waiting) {
        console.log("collector: another collector holds the lock; standing by");
        waiting = true;
      }
    } catch (e: any) {
      console.error("collector: cycle failed:", String(e?.message || e).slice(0, 300));
    }
    await sleep(Math.max(1000, interval - (Date.now() - started)));
  }
}
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { stopping = true; setTimeout(() => process.exit(0), 500); });
main();
