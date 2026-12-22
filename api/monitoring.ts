// Administrator-only monitoring endpoints. They read what the collector stored (monitor_samples,
// monitor_rollups, monitor_alerts) plus live application state; they never touch the host or Docker.
import { BadRequestException, Body, Controller, Get, Inject, Param, Patch, Query, Req, Res, forwardRef } from "@nestjs/common";
import { Request, Response } from "express";
import { z } from "zod";
import * as main from "./main";
import { system } from "./monitor";
import { csv } from "./csv";

// In-process API request timings for the last 5 minutes (health checks excluded).
const requests: { at: number; ms: number; status: number }[] = [];
export function recordRequest(ms: number, status: number) {
  requests.push({ at: Date.now(), ms, status });
  if (requests.length > 5000) requests.splice(0, requests.length - 5000);
}
export function requestStats() {
  const since = Date.now() - 300000;
  while (requests.length && requests[0].at < since) requests.shift();
  if (!requests.length) return { window_seconds: 300, count: 0, p50_ms: null, p95_ms: null, max_ms: null, error_pct: null };
  const ms = requests.map((r) => r.ms).sort((a, b) => a - b);
  const q = (p: number) => Math.round(ms[Math.min(ms.length - 1, Math.floor(p * ms.length))] * 10) / 10;
  return { window_seconds: 300, count: ms.length, p50_ms: q(0.5), p95_ms: q(0.95), max_ms: q(1),
    error_pct: Math.round((1000 * requests.filter((r) => r.status >= 500).length) / requests.length) / 10 };
}

export const RANGES: Record<string, { interval: string; bucket: string | null; seconds: number }> = {
  "1h": { interval: "1 hour", bucket: null, seconds: 3600 },
  "24h": { interval: "24 hours", bucket: "5 minutes", seconds: 86400 },
  "7d": { interval: "7 days", bucket: "1 hour", seconds: 604800 },
  "30d": { interval: "30 days", bucket: "4 hours", seconds: 2592000 },
};
const KEY = /^[a-z0-9_]{1,40}$/;
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new BadRequestException("Invalid fields: " + r.error.issues.map((i) => i.path.join(".") || i.message).join(", "));
  return r.data;
}
// Threshold limits per unit, so a typo cannot silence an alert by setting it out of range.
const LIMITS: Record<string, [number, number]> = { "%": [1, 100], ms: [10, 60000], "": [0, 1000] };

@Controller("api/monitoring")
export class Monitoring {
  constructor(@Inject(forwardRef(() => main.Storage)) private store: main.Storage) {}
  private get db() { return this.store.db; }
  private admin(req: Request) { return this.store.authorize(req, "admin"); }

  @Get("overview") async overview(@Req() req: Request) {
    await this.admin(req);
    const [latest, collector, open, rules, interval, app] = await Promise.all([
      this.db.query("SELECT at,metrics,detail FROM monitor_samples ORDER BY at DESC LIMIT 1").then((r) => r.rows[0] ?? null),
      this.db.query("SELECT heartbeat_at,detail,extract(epoch FROM now()-heartbeat_at)::int AS age_seconds FROM worker_status WHERE name='monitor'").then((r) => r.rows[0] ?? null),
      this.db.query("SELECT * FROM monitor_alerts WHERE resolved_at IS NULL ORDER BY severity='critical' DESC,started_at DESC").then((r) => r.rows),
      this.db.query("SELECT key,label,description,enabled,threshold,unit,duration_seconds,severity,updated_at FROM monitor_alert_rules ORDER BY key").then((r) => r.rows),
      this.db.query("SELECT value FROM settings WHERE key='monitor.interval_seconds'").then((r) => Number(r.rows[0]?.value ?? 30)),
      system(this.db, this.store.queue),
    ]);
    const [schedulers] = (await this.db.query(`SELECT
      (SELECT count(*) FILTER (WHERE enabled)::int FROM research_schedules) AS research_enabled,
      (SELECT min(next_run_at) FILTER (WHERE enabled) FROM research_schedules) AS research_next_run,
      (SELECT max(last_run_at) FROM research_schedules) AS research_last_run,
      (SELECT count(*) FILTER (WHERE enabled)::int FROM report_schedules) AS reports_enabled,
      (SELECT min(next_run_at) FILTER (WHERE enabled) FROM report_schedules) AS reports_next_run,
      (SELECT max(last_run_at) FROM report_schedules) AS reports_last_run,
      (SELECT value FROM settings WHERE key='research.enabled') AS research_on`)).rows;
    let queueWait: number | null = null;
    try {
      const [job] = await this.store.queue.getWaiting(0, 0);
      queueWait = job ? Math.round((Date.now() - job.timestamp) / 1000) : 0;
    } catch {}
    return {
      collector: collector ? { ...collector, interval_seconds: interval, online: collector.age_seconds <= Math.max(90, interval * 3) }
        : { heartbeat_at: null, age_seconds: null, interval_seconds: interval, online: false },
      latest, open_alerts: open, rules,
      app: { ...app, schedulers, discovery_queue_wait_seconds: queueWait, api_requests: requestStats() },
    };
  }

  @Get("history") async history(@Req() req: Request, @Query() q: unknown) {
    await this.admin(req);
    const { range, keys } = parse(z.object({ range: z.enum(["1h", "24h", "7d", "30d"]).default("1h"), keys: z.string().max(800).optional() }), q);
    const wanted = keys ? keys.split(",").filter((k) => KEY.test(k)) : null;
    const r = RANGES[range];
    const points = new Map<string, Record<string, [number, number]>>();
    if (!r.bucket) {
      const rows = (await this.db.query("SELECT at,metrics FROM monitor_samples WHERE at > now() - $1::interval ORDER BY at", [r.interval])).rows;
      for (const row of rows) {
        const v: Record<string, [number, number]> = {};
        for (const [k, x] of Object.entries(row.metrics as Record<string, number | null>))
          if (typeof x === "number" && (!wanted || wanted.includes(k))) v[k] = [x, x];
        points.set(row.at.toISOString(), v);
      }
    } else {
      // Weighted average of the 5-minute rollups per bucket; the peak is the maximum of maxima.
      const rows = (await this.db.query(`SELECT date_bin($2::interval, r.bucket, '2000-01-01'::timestamptz) AS t, k.key,
          sum((k.value->>0)::float8*(k.value->>2)::int)/nullif(sum((k.value->>2)::int),0) AS avg, max((k.value->>1)::float8) AS max
        FROM monitor_rollups r CROSS JOIN LATERAL jsonb_each(r.data) k
        WHERE r.bucket > now() - $1::interval AND ($3::text[] IS NULL OR k.key = ANY($3))
        GROUP BY 1,2 ORDER BY 1`, [r.interval, r.bucket, wanted])).rows;
      for (const row of rows) {
        const t = row.t.toISOString();
        if (!points.has(t)) points.set(t, {});
        points.get(t)![row.key] = [Math.round(row.avg * 100) / 100, Math.round(row.max * 100) / 100];
      }
    }
    const bucketSeconds = r.bucket ? { "5 minutes": 300, "1 hour": 3600, "4 hours": 14400 }[r.bucket]! : null;
    return { range, from: new Date(Date.now() - r.seconds * 1000).toISOString(), to: new Date().toISOString(), bucket_seconds: bucketSeconds,
      points: [...points].map(([t, v]) => ({ t, v })) };
  }

  @Get("alerts") async alerts(@Req() req: Request, @Query() q: unknown, @Res({ passthrough: true }) res: Response) {
    await this.admin(req);
    const f = parse(z.object({
      status: z.enum(["all", "open", "resolved"]).default("all"), rule: z.string().regex(KEY).optional(),
      page: z.coerce.number().int().min(1).max(10000).default(1), size: z.coerce.number().int().min(1).max(200).default(50),
      format: z.enum(["json", "csv"]).default("json"),
    }), q);
    const where = `WHERE ($1='all' OR ($1='open') = (resolved_at IS NULL)) AND ($2::text IS NULL OR rule=$2)`;
    if (f.format === "csv") {
      const rows = (await this.db.query(`SELECT * FROM monitor_alerts ${where} ORDER BY started_at DESC LIMIT 10000`, [f.status, f.rule ?? null])).rows;
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="alerts-${new Date().toISOString().slice(0, 10)}.csv"`);
      return csv(rows, ["id", "rule", "subject", "severity", "message", "value", "threshold", "started_at", "resolved_at", "email"]);
    }
    const [rows, total] = await Promise.all([
      this.db.query(`SELECT * FROM monitor_alerts ${where} ORDER BY started_at DESC LIMIT $3 OFFSET $4`, [f.status, f.rule ?? null, f.size, (f.page - 1) * f.size]),
      this.db.query(`SELECT count(*)::int AS n FROM monitor_alerts ${where}`, [f.status, f.rule ?? null]),
    ]);
    return { rows: rows.rows, total: total.rows[0].n, page: f.page, size: f.size };
  }

  @Patch("rules/:key") async rule(@Req() req: Request, @Param("key") key: string, @Body() body: unknown) {
    const user = await this.admin(req);
    const current = (await this.db.query("SELECT * FROM monitor_alert_rules WHERE key=$1", [key])).rows[0];
    if (!current) throw new BadRequestException("Unknown rule");
    const [lo, hi] = LIMITS[current.unit] ?? [0, 1000];
    const v = parse(z.object({
      enabled: z.boolean().optional(),
      threshold: current.threshold === null ? z.never().optional() : z.number().min(lo).max(hi).optional(),
      duration_seconds: z.number().int().min(0).max(86400).optional(),
    }).strict(), body);
    return this.store.mutate(user.id, "monitoring.rule." + key, async (c) => (await c.query(
      `UPDATE monitor_alert_rules SET enabled=coalesce($2,enabled),threshold=coalesce($3,threshold),
        duration_seconds=coalesce($4,duration_seconds),updated_at=now(),updated_by=$5 WHERE key=$1
       RETURNING key AS id,key,label,enabled,threshold,unit,duration_seconds,severity,updated_at`,
      [key, v.enabled ?? null, v.threshold ?? null, v.duration_seconds ?? null, user.id])).rows[0]);
  }
}
