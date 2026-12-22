// System measurements. Anything that cannot be measured is null (shown as "Unavailable"), never 0.
import { cpus, loadavg, totalmem, freemem } from "node:os";
import { readFile, statfs } from "node:fs/promises";
import { Pool } from "pg";
import { Queue } from "bullmq";

const started = Date.now();
async function cgroup(file: string) {
  try {
    const v = (await readFile("/sys/fs/cgroup/" + file, "utf8")).trim();
    return v === "max" ? null : Number(v);
  } catch {
    return null;
  }
}
async function disk(path: string) {
  try {
    const s = await statfs(path);
    return { path, total_bytes: s.blocks * s.bsize, free_bytes: s.bavail * s.bsize };
  } catch {
    return { path, total_bytes: null, free_bytes: null };
  }
}
let lastCpu: { usage: number; at: number } | null = null;
async function cpuPercent() {
  // cgroup v2 cpu.stat usage_usec delta between calls; null on the first call or without cgroups.
  try {
    const usage = Number((await readFile("/sys/fs/cgroup/cpu.stat", "utf8")).match(/usage_usec (\d+)/)![1]);
    const now = Date.now();
    const prev = lastCpu;
    lastCpu = { usage, at: now };
    if (!prev || now === prev.at) return null;
    return Math.round(((usage - prev.usage) / 1000 / (now - prev.at) / cpus().length) * 1000) / 10;
  } catch {
    return null;
  }
}

export async function system(db: Pool, queue: Queue) {
  const t = Date.now();
  let database: any = { ok: false, latency_ms: null, size_bytes: null, connections: null };
  try {
    const { rows: [r] } = await db.query("SELECT pg_database_size(current_database())::bigint AS size,(SELECT count(*) FROM pg_stat_activity WHERE datname=current_database())::int AS conns");
    database = { ok: true, latency_ms: Date.now() - t, size_bytes: Number(r.size), connections: r.conns, pool_total: db.totalCount, pool_idle: db.idleCount, pool_waiting: db.waitingCount };
  } catch {}
  let discovery_queue: any = { ok: false };
  try {
    discovery_queue = { ok: true, ...(await queue.getJobCounts("waiting", "active", "delayed", "failed", "completed")) };
  } catch {}
  const q = async (sql: string) => { try { return (await db.query(sql)).rows; } catch { return null; } };
  const [research, worker, datasets, usage, ai] = await Promise.all([
    q("SELECT state,count(*)::int AS n FROM research_jobs GROUP BY state"),
    q("SELECT heartbeat_at,detail,extract(epoch FROM now()-heartbeat_at)::int AS age_seconds FROM worker_status WHERE name='maps'"),
    q(`SELECT a.district,v.snapshot,a.activated_at,(v.metrics->>'properties')::int AS properties,
        extract(day FROM now()-v.snapshot)::int AS age_days FROM geo_district_active a JOIN geo_versions v ON v.hash=a.version ORDER BY a.district`),
    q("SELECT provider,requests FROM provider_usage WHERE day=current_date"),
    q(`SELECT coalesce(sum(input_tokens+output_tokens) FILTER (WHERE created_at>=date_trunc('day',now())),0)::int AS tokens_today,
        coalesce(sum(input_tokens+output_tokens) FILTER (WHERE created_at>=date_trunc('month',now())),0)::int AS tokens_month,
        coalesce(sum(cost_usd) FILTER (WHERE created_at>=date_trunc('day',now())),0)::float AS cost_today_usd,
        coalesce(sum(cost_usd) FILTER (WHERE created_at>=date_trunc('month',now())),0)::float AS cost_month_usd,
        count(*) FILTER (WHERE created_at>=date_trunc('day',now()))::int AS requests_today FROM ai_usage`),
  ]);
  const w = worker?.[0];
  return {
    measured_at: new Date().toISOString(),
    cpu: { cores: cpus().length, load_1m: loadavg()[0], container_percent: await cpuPercent() },
    memory: {
      api_rss_bytes: process.memoryUsage.rss(),
      container_current_bytes: await cgroup("memory.current"), container_limit_bytes: await cgroup("memory.max"),
      host_total_bytes: totalmem(), host_free_bytes: freemem(),
    },
    disk: [await disk("/"), await disk(process.env.DISCOVERY_DIR || "/data")],
    database, discovery_queue,
    research: research ? Object.fromEntries(research.map((r: any) => [r.state, r.n])) : null,
    worker: w ? { state: w.detail?.state, heartbeat_at: w.heartbeat_at, age_seconds: w.age_seconds, online: w.age_seconds < 120,
      free_disk_mb: w.detail?.free_disk_mb ?? null, available_memory_mb: w.detail?.available_memory_mb ?? null } : null,
    datasets, provider_usage_today: usage, ai,
    uptime_seconds: Math.round((Date.now() - started) / 1000),
  };
}
