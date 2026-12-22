// Platform endpoints behind the dashboard pages: research control, coverage, directory, CRM,
// sources, monitoring, activity, notifications, users, AI configuration and reports.
// All writes are audited through Storage.mutate; reads require a session.
import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Inject, Param, Patch, Post, Put, Query, Req, Res, forwardRef,
} from "@nestjs/common";
import { Request, Response } from "express";
import { PoolClient } from "pg";
import { z } from "zod";
import * as main from "./main";
type Storage = main.Storage;
import { hash } from "./security";
import { csv } from "./csv";
import { system } from "./monitor";
import { build, coverageSql, REPORT_KINDS, ReportKind } from "./reports";
import { AI_DEFAULTS, AI_KINDS, AI_STATUSES, checkConnection, classify, encrypt, leadSummary, narrate, Provider, safeBaseUrl, score, status, totals } from "./ai";
import { categories as CATEGORIES } from "./providers";

const text = (max: number) => z.string().trim().min(1).max(max);
const uuid = z.string().uuid();
const page = z.coerce.number().int().min(1).max(10000).default(1);
const size = z.coerce.number().int().min(1).max(200).default(50);
const category = z.enum(CATEGORIES as unknown as [string, ...string[]]);
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new BadRequestException("Invalid fields: " + r.error.issues.map((i) => i.path.join(".") || i.message).join(", "));
  return r.data;
}
function sendCsv(res: Response, name: string, rows: Record<string, unknown>[], columns?: string[]) {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${name}-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(csv(rows, columns));
}

// Settings that the dashboard may change, each with its own validation.
const SETTINGS: Record<string, z.ZodTypeAny> = {
  "research.enabled": z.boolean(),
  "research.allow_download": z.boolean(),
  "research.memory_limit_mb": z.number().int().min(256).max(1200),
  "research.min_free_disk_mb": z.number().int().min(512).max(500000),
  "research.min_available_memory_mb": z.number().int().min(256).max(64000),
  "research.max_attempts": z.number().int().min(1).max(10),
  "research.retry_base_seconds": z.number().int().min(10).max(86400),
  "research.default_max_results": z.number().int().min(1).max(50000),
  "reports.email_delivery_enabled": z.boolean(),
  "reports.email": z.object({
    from: z.string().max(254), smtp_host: z.string().max(253), smtp_port: z.number().int().min(1).max(65535),
    subject_prefix: z.string().max(60),
  }).strict(),
  "ai.enabled": z.boolean(),
  "ai.zero_cost_mode": z.boolean(),
  "ai.share_business_names": z.boolean(),
  "monitor.interval_seconds": z.number().int().min(10).max(300),
  "monitor.raw_retention_hours": z.number().int().min(2).max(168),
  "monitor.rollup_retention_days": z.number().int().min(1).max(90),
  "monitor.alert_retention_days": z.number().int().min(7).max(365),
  "monitor.email_alerts": z.boolean(),
  // A single DNS name to resolve (no scheme, no IP literal); empty disables the DNS check.
  "monitor.dns_name": z.union([z.literal(""), z.string().max(253).regex(/^(?=.*[a-z])[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i)]),
  // Approved external endpoints only: HTTPS, no credentials, at most five. Checked with HEAD requests.
  "monitor.http_targets": z.array(z.string().max(300).url().refine((u) => { const x = new URL(u); return x.protocol === "https:" && !x.username && !x.password; }, "HTTPS URL without credentials")).max(5),
  "monitor.external_interval_seconds": z.number().int().min(60).max(3600),
};

// Providers that are planned but not built. Listed so the dashboard can show them honestly.
const FUTURE_SOURCES = [
  { id: "overpass-live", name: "OpenStreetMap Overpass (live queries)", status: "disabled", reason: "Public Overpass requests are disabled by policy; offline Geofabrik extracts are used instead." },
  { id: "google-places", name: "Google Places", status: "not-implemented", reason: "Paid API; requires a contract and key. No integration exists." },
  { id: "tourism-board", name: "Nepal Tourism Board registry", status: "not-implemented", reason: "No approved data-sharing agreement or adapter." },
  { id: "booking-platforms", name: "Online travel agency listings", status: "not-implemented", reason: "Terms of service do not permit scraping; no licensed feed." },
  { id: "csv-upload", name: "Reviewed CSV upload", status: "not-implemented", reason: "Planned: admin-uploaded, manually reviewed lists." },
];

const directoryFilters = z.object({
  province: text(80).optional(), district: text(80).optional(), municipality: text(120).optional(),
  category: category.optional(), q: text(120).optional(), lead: z.enum(["any", "none", "linked"]).default("any"),
  page, size, format: z.enum(["json", "csv"]).default("json"),
});
const leadFilters = z.object({
  q: text(120).optional(), stage: z.enum(["new", "qualified", "won", "lost"]).optional(),
  review: z.enum(["pending", "approved", "rejected"]).optional(), tag: text(40).optional(),
  district: text(80).optional(), category: category.optional(),
  page, size, format: z.enum(["json", "csv"]).default("json"),
});
const leadSelect = `SELECT l.id,l.name,l.category,l.city,l.district,l.province,l.address,l.website,l.stage,l.review_status,
  l.reviewed_at,l.notes,l.tags,l.verification,l.created_at,l.last_discovered_at,
  (SELECT count(*)::int FROM lead_sources s WHERE s.lead_id=l.id) AS source_count,
  (SELECT s.url FROM lead_sources s WHERE s.lead_id=l.id ORDER BY s.observed_at LIMIT 1) AS source,
  (SELECT s.dataset_version FROM lead_sources s WHERE s.lead_id=l.id AND s.dataset_version IS NOT NULL LIMIT 1) AS dataset_version,
  (SELECT s.latitude FROM lead_sources s WHERE s.lead_id=l.id AND s.latitude IS NOT NULL LIMIT 1) AS latitude,
  (SELECT s.longitude FROM lead_sources s WHERE s.lead_id=l.id AND s.longitude IS NOT NULL LIMIT 1) AS longitude
  FROM leads l`;

@Controller("api")
export class Platform {
  // main.ts imports this module, so the Storage reference is resolved lazily.
  constructor(@Inject(forwardRef(() => main.Storage)) private store: Storage) {}
  private get db() { return this.store.db; }
  private auth(req: Request, level: "read" | "write" | "admin" = "read") { return this.store.authorize(req, level); }
  private async rows(sql: string, args: unknown[] = []) { return (await this.db.query(sql, args)).rows; }
  private async setting(key: string) { return (await this.db.query("SELECT value FROM settings WHERE key=$1", [key])).rows[0]?.value; }

  // ---------- Overview ----------
  @Get("overview") async overview(@Req() req: Request) {
    const user = await this.auth(req);
    const [[counts], recentJobs, notifications, research] = await Promise.all([
      this.rows(`SELECT (SELECT count(*)::int FROM leads) AS leads,
        (SELECT count(*)::int FROM leads WHERE review_status='pending') AS pending_review,
        (SELECT count(*)::int FROM leads WHERE stage='won') AS won,
        (SELECT count(*)::int FROM geo_district_active) AS districts_processed,
        (SELECT count(DISTINCT district)::int FROM locations) AS districts_total,
        (SELECT count(*)::int FROM geo_properties p JOIN geo_district_active a ON a.version=p.version) AS businesses,
        (SELECT count(*)::int FROM research_jobs WHERE state IN ('queued','running','paused')) AS research_open,
        (SELECT count(*)::int FROM discovery_jobs WHERE created_at>=now()-interval '7 days') AS searches_week`),
      this.rows(`SELECT id,district,state,progress,step,created_at,finished_at,error FROM research_jobs ORDER BY created_at DESC LIMIT 5`),
      this.rows(`SELECT n.id,n.level,n.title,n.created_at FROM notifications n WHERE ${audience(user.role)}
        AND NOT EXISTS(SELECT 1 FROM notification_reads r WHERE r.notification_id=n.id AND r.user_id=$1) ORDER BY id DESC LIMIT 5`, [user.id]),
      this.setting("research.enabled"),
    ]);
    const categoryMix = await this.rows(`SELECT p.category,count(*)::int AS n FROM geo_properties p
      JOIN geo_district_active a ON a.version=p.version GROUP BY 1 ORDER BY 2 DESC`);
    return { counts, category_mix: categoryMix, research_enabled: research === true, recent_research: recentJobs, unread: notifications, role: user.role };
  }

  // ---------- Geographic coverage ----------
  @Get("coverage") async coverage(@Req() req: Request, @Query() q: unknown, @Res({ passthrough: true }) res: Response) {
    await this.auth(req);
    const { format } = parse(z.object({ format: z.enum(["json", "csv"]).default("json") }), q);
    const rows = await this.rows(coverageSql);
    if (format === "csv") return sendCsv(res, "coverage", rows, ["province", "district", "status", "municipalities", "mapped", "review", "properties", "snapshot", "activated_at", "last_job_state", "version"]);
    return rows;
  }
  @Get("coverage/:district") async district(@Req() req: Request, @Param("district") d: string) {
    await this.auth(req);
    const district = parse(text(80), d);
    const municipalities = await this.rows(`SELECT l.municipality,c.relation,c.osm_name,c.name_check,c.reviewed_at,
        (SELECT count(*)::int FROM geo_properties p JOIN geo_district_active a ON a.version=p.version WHERE p.location_id=l.id) AS properties
      FROM locations l LEFT JOIN geo_crosswalk c USING(province,district,municipality) WHERE l.district=$1 ORDER BY l.municipality`, [district]);
    if (!municipalities.length) throw new BadRequestException("Unknown district");
    const [active] = await this.rows(`SELECT a.version,a.activated_at,v.snapshot,v.source_url,v.metrics FROM geo_district_active a
      JOIN geo_versions v ON v.hash=a.version WHERE a.district=$1`, [district]);
    const history = await this.rows(`SELECT id,state,created_at,finished_at,result,error FROM research_jobs WHERE district=$1 ORDER BY created_at DESC LIMIT 20`, [district]);
    return { district, municipalities, active: active ?? null, history };
  }
  // An administrator confirms a municipality whose OSM name differs too much to match automatically.
  @Post("coverage/review") async approveCrosswalk(@Req() req: Request, @Body() body: unknown) {
    const user = await this.auth(req, "admin");
    const { district, municipality } = parse(z.object({ district: text(80), municipality: text(120) }).strict(), body);
    return this.store.mutate(user.id, "crosswalk.approve", async (c) => (await c.query(
      `UPDATE geo_crosswalk SET name_check='approved',reviewed_by=$3,reviewed_at=now()
       WHERE district=$1 AND municipality=$2 AND name_check='review' RETURNING district||'/'||municipality AS id,*`, [district, municipality, user.id])).rows[0]);
  }

  // ---------- Research center ----------
  @Get("research/status") async researchStatus(@Req() req: Request) {
    await this.auth(req);
    const settings = Object.fromEntries((await this.rows("SELECT key,value FROM settings WHERE key LIKE 'research.%'")).map((r) => [r.key, r.value]));
    const [worker] = await this.rows("SELECT heartbeat_at,detail,extract(epoch FROM now()-heartbeat_at)::int AS age_seconds FROM worker_status WHERE name='maps'");
    const counts = Object.fromEntries((await this.rows("SELECT state,count(*)::int AS n FROM research_jobs GROUP BY state")).map((r) => [r.state, r.n]));
    return { settings, worker: worker ? { ...worker, online: worker.age_seconds < 120 } : null, counts };
  }
  @Get("research/jobs") async researchJobs(@Req() req: Request, @Query() q: unknown) {
    await this.auth(req);
    const f = parse(z.object({ state: z.enum(["queued", "running", "paused", "cancelled", "completed", "failed"]).optional(), district: text(80).optional(), page, size }), q);
    const rows = await this.rows(`SELECT j.*,u.email AS requested_by_email,count(*) OVER()::int AS total FROM research_jobs j
      LEFT JOIN users u ON u.id=j.requested_by WHERE ($1::text IS NULL OR j.state=$1) AND ($2::text IS NULL OR j.district=$2)
      ORDER BY j.created_at DESC LIMIT $3 OFFSET $4`, [f.state ?? null, f.district ?? null, f.size, (f.page - 1) * f.size]);
    return { rows, total: rows[0]?.total ?? 0, page: f.page, size: f.size };
  }
  // Queue research for one or more districts. Unsupported districts are reported, never queued.
  @Post("research/jobs") async queueResearch(@Req() req: Request, @Body() body: unknown) {
    const user = await this.auth(req, "admin");
    const f = parse(z.object({
      districts: z.array(text(80)).min(1).max(77), categories: z.array(category).min(1).max(7).optional(),
      max_results: z.number().int().min(1).max(50000).optional(), priority: z.number().int().min(-10).max(10).default(0),
    }).strict(), body);
    const memory = Number(await this.setting("research.memory_limit_mb")) || 768;
    const maxAttempts = Number(await this.setting("research.max_attempts")) || 3;
    const maxResults = f.max_results ?? (Number(await this.setting("research.default_max_results")) || 5000);
    const cats = f.categories ?? ["Hotel", "Resort", "Guesthouse", "Homestay", "Lodge"];
    const queued: any[] = [], skipped: { district: string; reason: string }[] = [];
    for (const district of [...new Set(f.districts)]) {
      const [s] = await this.rows(`SELECT min(l.province) AS province,count(*)::int AS n,count(c.relation)::int AS mapped,
        count(*) FILTER (WHERE c.name_check='review')::int AS review FROM locations l LEFT JOIN geo_crosswalk c USING(province,district,municipality) WHERE l.district=$1`, [district]);
      if (!s.n) { skipped.push({ district, reason: "Unknown district" }); continue; }
      if (s.mapped < s.n) { skipped.push({ district, reason: `${s.n - s.mapped} municipality boundaries are not mapped; district is unsupported` }); continue; }
      if (s.review) { skipped.push({ district, reason: `${s.review} municipality name(s) need admin review in Geographic Coverage` }); continue; }
      try {
        queued.push(await this.store.mutate(user.id, "research.queue", async (c) => (await c.query(
          `INSERT INTO research_jobs(province,district,categories,max_results,memory_limit_mb,priority,max_attempts,requested_by)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [s.province, district, cats, maxResults, memory, f.priority, maxAttempts, user.id])).rows[0]));
      } catch (e) {
        if (e instanceof BadRequestException) skipped.push({ district, reason: "A research job for this district is already open" });
        else throw e;
      }
    }
    return { queued, skipped, research_enabled: (await this.setting("research.enabled")) === true };
  }
  @Post("research/jobs/:id/:action") async controlResearch(@Req() req: Request, @Param("id") id: string, @Param("action") action: string) {
    const user = await this.auth(req, "admin");
    const a = parse(z.enum(["pause", "resume", "cancel", "retry"]), action);
    const sql = {
      // Running jobs are signalled through `control`; the worker stops the child and records the state.
      pause: `UPDATE research_jobs SET state=CASE WHEN state='queued' THEN 'paused' ELSE state END,
              control=CASE WHEN state='running' THEN 'pause' ELSE control END WHERE id=$1 AND state IN ('queued','running') RETURNING *`,
      resume: `UPDATE research_jobs SET state='queued',control=NULL,run_after=now() WHERE id=$1 AND state='paused' RETURNING *`,
      cancel: `UPDATE research_jobs SET state=CASE WHEN state='running' THEN state ELSE 'cancelled' END,
              control=CASE WHEN state='running' THEN 'cancel' ELSE control END,
              finished_at=CASE WHEN state='running' THEN finished_at ELSE now() END WHERE id=$1 AND state IN ('queued','running','paused') RETURNING *`,
      retry: `INSERT INTO research_jobs(province,district,categories,max_results,memory_limit_mb,priority,max_attempts,requested_by)
              SELECT province,district,categories,max_results,memory_limit_mb,priority,max_attempts,$2 FROM research_jobs
              WHERE id=$1 AND state IN ('failed','cancelled') RETURNING *`,
    }[a];
    return this.store.mutate(user.id, "research." + a, async (c) => (await c.query(sql, a === "retry" ? [parse(uuid, id), user.id] : [parse(uuid, id)])).rows[0]);
  }
  @Get("research/schedules") async schedules(@Req() req: Request) {
    await this.auth(req);
    return this.rows("SELECT * FROM research_schedules ORDER BY position,created_at");
  }
  private scheduleBody = z.object({
    name: text(120), districts: z.array(text(80)).min(1).max(77), categories: z.array(category).min(1).max(7),
    max_results: z.number().int().min(1).max(50000), interval_hours: z.number().int().min(1).max(8760),
    priority: z.number().int().min(-10).max(10).default(0), enabled: z.boolean().default(false),
    next_run_at: z.string().datetime().optional(),
  }).strict();
  @Post("research/schedules") async createSchedule(@Req() req: Request, @Body() body: unknown) {
    const user = await this.auth(req, "admin");
    const s = parse(this.scheduleBody, body);
    await this.knownDistricts(s.districts);
    return this.store.mutate(user.id, "research.schedule.create", async (c) => (await c.query(
      `INSERT INTO research_schedules(name,districts,categories,max_results,interval_hours,priority,enabled,next_run_at,created_by,position)
       VALUES($1,$2,$3,$4,$5,$6,$7,coalesce($8::timestamptz,now()),$9,(SELECT coalesce(max(position),0)+1 FROM research_schedules)) RETURNING *`,
      [s.name, s.districts, s.categories, s.max_results, s.interval_hours, s.priority, s.enabled, s.next_run_at ?? null, user.id])).rows[0]);
  }
  @Patch("research/schedules/:id") async updateSchedule(@Req() req: Request, @Param("id") id: string, @Body() body: unknown) {
    const user = await this.auth(req, "admin");
    const s = parse(this.scheduleBody.partial(), body);
    if (s.districts) await this.knownDistricts(s.districts);
    return this.store.mutate(user.id, "research.schedule.update", async (c) => (await c.query(
      `UPDATE research_schedules SET name=coalesce($2,name),districts=coalesce($3,districts),categories=coalesce($4,categories),
       max_results=coalesce($5,max_results),interval_hours=coalesce($6,interval_hours),priority=coalesce($7,priority),
       enabled=coalesce($8,enabled),next_run_at=coalesce($9::timestamptz,next_run_at) WHERE id=$1 RETURNING *`,
      [parse(uuid, id), s.name ?? null, s.districts ?? null, s.categories ?? null, s.max_results ?? null, s.interval_hours ?? null,
        s.priority ?? null, s.enabled ?? null, s.next_run_at ?? null])).rows[0]);
  }
  @Delete("research/schedules/:id") async deleteSchedule(@Req() req: Request, @Param("id") id: string) {
    const user = await this.auth(req, "admin");
    return this.store.mutate(user.id, "research.schedule.delete", async (c) => (await c.query("DELETE FROM research_schedules WHERE id=$1 RETURNING id", [parse(uuid, id)])).rows[0]);
  }
  private async knownDistricts(districts: string[]) {
    const known = new Set((await this.rows("SELECT DISTINCT district FROM locations WHERE district=ANY($1)", [districts])).map((r) => r.district));
    const unknown = districts.filter((d) => !known.has(d));
    if (unknown.length) throw new BadRequestException("Unknown district(s): " + unknown.join(", "));
  }
  @Get("locations") async locations(@Req() req: Request) {
    await this.auth(req);
    return this.rows("SELECT province,district,array_agg(municipality ORDER BY municipality) AS municipalities FROM locations GROUP BY 1,2 ORDER BY 1,2");
  }

  // ---------- Settings ----------
  @Get("settings") async settings(@Req() req: Request) {
    await this.auth(req, "admin");
    return this.rows("SELECT s.key,s.value,s.updated_at,u.email AS updated_by FROM settings s LEFT JOIN users u ON u.id=s.updated_by ORDER BY key");
  }
  @Patch("settings") async updateSetting(@Req() req: Request, @Body() body: unknown) {
    const user = await this.auth(req, "admin");
    const { key, value } = parse(z.object({ key: z.enum(Object.keys(SETTINGS) as [string, ...string[]]), value: z.unknown() }).strict(), body);
    const v = parse(SETTINGS[key], value);
    return this.store.mutate(user.id, "settings." + key, async (c) => (await c.query(
      "UPDATE settings SET value=$2::jsonb,updated_at=now(),updated_by=$3 WHERE key=$1 RETURNING key AS id,key,value,updated_at", [key, JSON.stringify(v), user.id])).rows[0]);
  }

  // ---------- Business directory (processed map data) ----------
  @Get("directory") async directory(@Req() req: Request, @Query() q: unknown, @Res({ passthrough: true }) res: Response) {
    await this.auth(req);
    const f = parse(directoryFilters, q);
    const limit = f.format === "csv" ? 50000 : f.size;
    const rows = await this.rows(`SELECT p.osm_type,p.osm_id,p.name,p.category,l.municipality,l.district,l.province,p.address,
        p.latitude,p.longitude,p.verification,v.snapshot,p.version AS dataset_version,
        'https://www.openstreetmap.org/'||p.osm_type||'/'||p.osm_id AS source,
        ls.lead_id,ld.stage AS lead_stage,ld.review_status AS lead_review,count(*) OVER()::int AS total
      FROM geo_district_active a JOIN geo_properties p ON p.version=a.version JOIN geo_versions v ON v.hash=p.version
      JOIN locations l ON l.id=p.location_id
      LEFT JOIN lead_sources ls ON ls.url='https://www.openstreetmap.org/'||p.osm_type||'/'||p.osm_id
      LEFT JOIN leads ld ON ld.id=ls.lead_id
      WHERE ($1::text IS NULL OR l.province=$1) AND ($2::text IS NULL OR l.district=$2) AND ($3::text IS NULL OR l.municipality=$3)
        AND ($4::text IS NULL OR p.category=$4) AND ($5::text IS NULL OR position(lower($5) IN lower(p.name||' '||coalesce(p.address,'')))>0)
        AND ($6='any' OR ($6='none')=(ls.lead_id IS NULL))
      ORDER BY l.district,l.municipality,p.name,p.osm_id LIMIT $7 OFFSET $8`,
      [f.province ?? null, f.district ?? null, f.municipality ?? null, f.category ?? null, f.q ?? null, f.lead, limit, f.format === "csv" ? 0 : (f.page - 1) * f.size]);
    if (f.format === "csv") return sendCsv(res, "directory", rows, ["name", "category", "municipality", "district", "province", "address", "latitude", "longitude", "verification", "source", "dataset_version", "snapshot", "lead_stage", "lead_review"]);
    const attribution = "© OpenStreetMap contributors, ODbL 1.0 (via Geofabrik extract)";
    return { rows, total: rows[0]?.total ?? 0, page: f.page, size: f.size, attribution };
  }
  // Manual, per-record "add to leads". Leads start pending review; no contact details are created.
  @Post("directory/leads") async addFromDirectory(@Req() req: Request, @Body() body: unknown) {
    const user = await this.auth(req, "write");
    const { items } = parse(z.object({ items: z.array(z.object({ osm_type: z.enum(["node", "way", "relation"]), osm_id: z.number().int().positive() }).strict()).min(1).max(50) }).strict(), body);
    const added: string[] = [], existing: string[] = [];
    for (const it of items) {
      const url = `https://www.openstreetmap.org/${it.osm_type}/${it.osm_id}`;
      const r = await this.store.mutate(user.id, "directory.add", async (c: PoolClient) => {
        const [p] = (await c.query(`SELECT p.*,l.municipality,l.district,l.province FROM geo_district_active a
          JOIN geo_properties p ON p.version=a.version JOIN locations l ON l.id=p.location_id WHERE p.osm_type=$1 AND p.osm_id=$2`, [it.osm_type, it.osm_id])).rows;
        if (!p) return null;
        const known = (await c.query("SELECT lead_id FROM lead_sources WHERE url=$1", [url])).rows[0];
        if (known) return { id: known.lead_id, existing: true };
        const address = p.address ?? `Map pin ${p.latitude.toFixed(6)}, ${p.longitude.toFixed(6)}`;
        const lead = (await c.query(`INSERT INTO leads(name,city,address,source,category,province,district,verification,last_discovered_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,'unverified',now()) ON CONFLICT DO NOTHING RETURNING id`,
          [p.name, p.municipality, address, url, p.category, p.province, p.district])).rows[0];
        if (!lead) {
          const dup = (await c.query("SELECT id FROM leads WHERE lower(name)=lower($1) AND lower(city)=lower($2) AND lower(address)=lower($3)", [p.name, p.municipality, address])).rows[0];
          return dup ? { id: dup.id, existing: true } : null;
        }
        // The trigger registered the primary source; attach provenance to it.
        await c.query("UPDATE lead_sources SET provider='geofabrik-nepal',longitude=$2,latitude=$3,dataset_version=$4 WHERE url=$1", [url, p.longitude, p.latitude, p.version]);
        return { id: lead.id, existing: false };
      });
      (r.existing ? existing : added).push(r.id);
    }
    return { added, existing };
  }

  // ---------- Lead management (CRM) ----------
  @Get("crm/leads") async crmLeads(@Req() req: Request, @Query() q: unknown, @Res({ passthrough: true }) res: Response) {
    await this.auth(req);
    const f = parse(leadFilters, q);
    const limit = f.format === "csv" ? 50000 : f.size;
    const rows = await this.rows(`SELECT * ,count(*) OVER()::int AS total FROM (${leadSelect}) l
      WHERE ($1::text IS NULL OR position(lower($1) IN lower(name||' '||city||' '||address||' '||notes))>0)
        AND ($2::text IS NULL OR stage=$2) AND ($3::text IS NULL OR review_status=$3) AND ($4::text IS NULL OR $4=ANY(tags))
        AND ($5::text IS NULL OR district=$5) AND ($6::text IS NULL OR category=$6)
      ORDER BY created_at DESC,id LIMIT $7 OFFSET $8`,
      [f.q ?? null, f.stage ?? null, f.review ?? null, f.tag ?? null, f.district ?? null, f.category ?? null, limit, f.format === "csv" ? 0 : (f.page - 1) * f.size]);
    if (f.format === "csv") return sendCsv(res, "leads", rows, ["name", "category", "city", "district", "province", "address", "latitude", "longitude", "stage", "review_status", "tags", "notes", "verification", "source", "dataset_version", "created_at"]);
    return { rows, total: rows[0]?.total ?? 0, page: f.page, size: f.size };
  }
  @Get("crm/leads/:id") async crmLead(@Req() req: Request, @Param("id") id: string) {
    await this.auth(req);
    const [lead] = await this.rows(leadSelect + " WHERE l.id=$1", [parse(uuid, id)]);
    if (!lead) throw new BadRequestException("Unknown lead");
    const [sources, consent, outputs, activity] = await Promise.all([
      this.rows("SELECT url,provider,observed_at,latitude,longitude,dataset_version FROM lead_sources WHERE lead_id=$1 ORDER BY observed_at", [lead.id]),
      this.rows("SELECT channel,decision,evidence,recorded_at FROM consent_events WHERE lead_id=$1 ORDER BY id DESC LIMIT 20", [lead.id]),
      this.rows("SELECT kind,method,provider,model,content,created_at FROM ai_outputs WHERE target_type='lead' AND target=$1 ORDER BY created_at DESC LIMIT 10", [lead.id]),
      this.rows("SELECT a.action,a.recorded_at,u.email FROM audit a LEFT JOIN users u ON u.id=a.actor WHERE a.target=$1 OR a.target LIKE '%:'||$1 ORDER BY a.id DESC LIMIT 30", [lead.id]),
    ]);
    return { lead, sources, consent, intelligence: outputs, activity, score: score(lead) };
  }
  @Patch("crm/leads/:id") async updateLead(@Req() req: Request, @Param("id") id: string, @Body() body: unknown) {
    const user = await this.auth(req, "write");
    const f = parse(z.object({
      notes: z.string().max(4000).optional(), tags: z.array(z.string().trim().min(1).max(40).regex(/^[\p{L}\p{N} _-]+$/u)).max(20).optional(),
      stage: z.enum(["new", "qualified", "won", "lost"]).optional(),
    }).strict().refine((v) => Object.keys(v).length > 0), body);
    return this.store.mutate(user.id, "lead.update", async (c) => (await c.query(
      `UPDATE leads SET notes=coalesce($2,notes),tags=coalesce($3,tags),stage=coalesce($4,stage) WHERE id=$1 RETURNING *`,
      [parse(uuid, id), f.notes ?? null, f.tags ? [...new Set(f.tags.map((t) => t.toLowerCase()))] : null, f.stage ?? null])).rows[0]);
  }
  @Post("crm/leads/:id/review") async reviewLead(@Req() req: Request, @Param("id") id: string, @Body() body: unknown) {
    const user = await this.auth(req, "write");
    const { decision } = parse(z.object({ decision: z.enum(["approved", "rejected", "pending"]) }).strict(), body);
    return this.store.mutate(user.id, "lead.review." + decision, async (c) => (await c.query(
      `UPDATE leads SET review_status=$2,reviewed_by=CASE WHEN $2='pending' THEN NULL ELSE $3::uuid END,
       reviewed_at=CASE WHEN $2='pending' THEN NULL ELSE now() END WHERE id=$1 RETURNING *`, [parse(uuid, id), decision, user.id])).rows[0]);
  }
  // Possible duplicates: same district and the same name once punctuation and spacing are removed,
  // or sources within ~50 m of each other. Shown for manual review; nothing is merged automatically.
  @Get("crm/duplicates") async duplicates(@Req() req: Request) {
    await this.auth(req);
    return this.rows(`WITH k AS (
        SELECT l.id,l.name,l.city,l.district,l.address,l.created_at,regexp_replace(lower(l.name),'[^[:alnum:]]+','','g') AS key,
          (SELECT point(s.longitude,s.latitude) FROM lead_sources s WHERE s.lead_id=l.id AND s.latitude IS NOT NULL LIMIT 1) AS pt FROM leads l),
      pairs AS (
        SELECT a.id AS a,b.id AS b,CASE WHEN a.key=b.key THEN 'same name' ELSE 'within 50 m' END AS reason
        FROM k a JOIN k b ON a.id<b.id AND coalesce(a.district,'')=coalesce(b.district,'')
        WHERE a.key=b.key OR (a.pt IS NOT NULL AND b.pt IS NOT NULL AND (a.pt<->b.pt)<0.0005))
      SELECT p.reason,json_build_object('id',a.id,'name',a.name,'city',a.city,'address',a.address) AS first,
        json_build_object('id',b.id,'name',b.name,'city',b.city,'address',b.address) AS second
      FROM pairs p JOIN k a ON a.id=p.a JOIN k b ON b.id=p.b ORDER BY a.name LIMIT 200`);
  }
  // Deterministic score and summary, plus an optional AI narrative when enabled and within budget.
  @Post("crm/leads/:id/intelligence") async leadIntelligence(@Req() req: Request, @Param("id") id: string) {
    const user = await this.auth(req, "write");
    const [lead] = await this.rows(leadSelect + " WHERE l.id=$1", [parse(uuid, id)]);
    if (!lead) throw new BadRequestException("Unknown lead");
    const s = score(lead), summary = leadSummary(lead);
    const ai = await narrate(this.db, user.id, "lead-summary", lead.id, {
      facts: { name: lead.name, category: lead.category, municipality: lead.city, district: lead.district, province: lead.province, stage: lead.stage,
        review: lead.review_status, sources: lead.source_count, verification: lead.verification, has_street_address: !!lead.address && !/^Map pin /.test(lead.address) },
      instruction: "Write 3 short sentences about this business from public map data (may be incomplete): what it likely is, why a hotel-management-software seller might contact it, and what to verify first. Do not invent facts, names, contact details or numbers.",
      local: summary,
    });
    const content = { score: s, summary, ai };
    await this.store.mutate(user.id, "ai.lead", async (c) => (await c.query(
      `INSERT INTO ai_outputs(target_type,target,kind,method,provider,model,content,created_by) VALUES('lead',$1,'summary',$2,$3,$4,$5,$6) RETURNING id`,
      [lead.id, ai.used ? "ai" : "deterministic", (ai as any).provider ?? null, (ai as any).model ?? null, content, user.id])).rows[0]);
    return content;
  }

  // ---------- AI intelligence ----------
  @Get("ai/district/:district") async districtIntelligence(@Req() req: Request, @Param("district") d: string) {
    await this.auth(req);
    return this.districtFacts(parse(text(80), d));
  }
  private async districtFacts(district: string) {
    const [facts] = await this.rows(`SELECT a.version,v.snapshot,(v.metrics->>'truncated')::boolean AS truncated,
        (SELECT json_object_agg(category,n) FROM (SELECT p.category,count(*)::int n FROM geo_properties p WHERE p.version=a.version GROUP BY 1) x) AS by_category,
        (SELECT json_agg(x ORDER BY n DESC) FROM (SELECT l.municipality,count(*)::int n FROM geo_properties p JOIN locations l ON l.id=p.location_id WHERE p.version=a.version GROUP BY 1) x) AS by_municipality,
        (SELECT count(*)::int FROM leads WHERE district=$1) AS leads,
        (SELECT count(*)::int FROM leads WHERE district=$1 AND stage='won') AS won
      FROM geo_district_active a JOIN geo_versions v ON v.hash=a.version WHERE a.district=$1`, [district]);
    if (!facts) return { district, processed: false, note: "No processed dataset for this district. Nothing is inferred." };
    const lodging = ["Hotel", "Resort", "Guesthouse", "Homestay", "Lodge"].reduce((s, k) => s + (facts.by_category?.[k] ?? 0), 0);
    const dining = (facts.by_category?.Restaurant ?? 0) + (facts.by_category?.Cafe ?? 0);
    const untouched = Math.max(0, lodging - facts.leads);
    const opportunity = {
      method: "deterministic-v1",
      lodging, dining, leads: facts.leads, won: facts.won, lodging_not_in_crm: untouched,
      penetration_percent: lodging ? Math.round((facts.won / lodging) * 1000) / 10 : null,
      top_municipalities: (facts.by_municipality ?? []).slice(0, 5),
      notes: [
        `${lodging} lodging and ${dining} dining businesses are mapped in ${district} (snapshot ${String(facts.snapshot).slice(0, 10)}).`,
        `${untouched} lodging businesses are not yet in the CRM.`,
        facts.truncated ? "The dataset hit its result limit; counts are a lower bound." : "Counts cover every mapped match in the processed categories.",
        "Map coverage is incomplete in rural areas; absence from the map does not mean absence of a business.",
      ],
    };
    return { district, processed: true, ...facts, opportunity };
  }
  @Post("ai/district/:district/summary") async districtSummary(@Req() req: Request, @Param("district") d: string) {
    const user = await this.auth(req, "write");
    const facts = await this.districtFacts(parse(text(80), d));
    if (!facts.processed) return facts;
    const o = (facts as any).opportunity;
    const ai = await narrate(this.db, user.id, "research-summary", facts.district, {
      facts: { district: facts.district, ...o },
      instruction: "Write a 4-sentence briefing for a hotel software sales team from these OpenStreetMap-derived, unverified district facts. Use only these facts and keep their caveats.",
      local: o.notes.join(" "),
    });
    const content = { opportunity: (facts as any).opportunity, ai };
    await this.store.mutate(user.id, "ai.district", async (c) => (await c.query(
      `INSERT INTO ai_outputs(target_type,target,kind,method,provider,model,content,created_by) VALUES('district',$1,'research-summary',$2,$3,$4,$5,$6) RETURNING id`,
      [facts.district, ai.used ? "ai" : "deterministic", (ai as any).provider ?? null, (ai as any).model ?? null, content, user.id])).rows[0]);
    return content;
  }
  @Get("ai/providers") async aiProviders(@Req() req: Request) {
    await this.auth(req, "admin");
    const zeroCost = (await this.setting("ai.zero_cost_mode")) !== false;
    const rows: Provider[] = await this.rows("SELECT * FROM ai_providers ORDER BY priority,id");
    const stats = Object.fromEntries((await this.rows(`SELECT provider,count(*) FILTER (WHERE status<>'blocked')::int AS requests,
        count(*) FILTER (WHERE status='ok')::int AS ok,count(*) FILTER (WHERE status='error')::int AS errors,
        count(*) FILTER (WHERE status='invalid')::int AS invalid,count(*) FILTER (WHERE status='blocked')::int AS blocked,
        count(*) FILTER (WHERE error_kind='rate-limited')::int AS rate_limited,count(*) FILTER (WHERE error_kind='timeout')::int AS timeouts,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE status='ok')::int AS p50_ms,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE status='ok')::int AS p95_ms
      FROM ai_usage WHERE created_at>now()-interval '24 hours' AND purpose<>'connection-test' GROUP BY provider`)).map((r) => [r.provider, r]));
    const out = [];
    for (const p of rows) {
      const { key_ciphertext, ...rest } = p;
      const t = await totals(this.db, p.id);
      out.push({ ...rest, has_key: !!key_ciphertext, ...status(p, t, zeroCost), totals: t, last_24h: stats[p.id] ?? null });
    }
    return { providers: out, kinds: AI_KINDS, defaults: AI_DEFAULTS, statuses: AI_STATUSES, ai_enabled: (await this.setting("ai.enabled")) === true,
      zero_cost_mode: zeroCost, share_business_names: (await this.setting("ai.share_business_names")) === true,
      secret_configured: (process.env.APP_SECRET ?? "").length >= 32 };
  }
  @Put("ai/providers/:id") async saveProvider(@Req() req: Request, @Param("id") id: string, @Body() body: unknown) {
    const user = await this.auth(req, "admin");
    const p = parse(z.object({
      kind: z.enum(AI_KINDS), base_url: z.string().url().max(300), model: text(120), enabled: z.boolean(),
      api_key: z.string().min(8).max(400).optional(),
      input_usd_per_mtok: z.number().min(0).max(10000), output_usd_per_mtok: z.number().min(0).max(10000),
      daily_budget_usd: z.number().min(0).max(100000), monthly_budget_usd: z.number().min(0).max(1000000),
      daily_request_limit: z.number().int().min(0).max(100000), max_output_tokens: z.number().int().min(16).max(4000),
      approved: z.boolean().optional(), no_charge: z.boolean().optional(), priority: z.number().int().min(1).max(1000).optional(),
      timeout_ms: z.number().int().min(2000).max(120000).optional(), max_retries: z.number().int().min(0).max(2).optional(),
      max_input_chars: z.number().int().min(500).max(20000).optional(),
      daily_token_limit: z.number().int().min(0).max(1e9).nullable().optional(), monthly_token_limit: z.number().int().min(0).max(1e10).nullable().optional(),
    }).strict(), body);
    const pid = parse(z.string().regex(/^[a-z0-9-]{1,40}$/), id);
    let base: string;
    try { base = safeBaseUrl(p.base_url); } catch (e: any) { throw new BadRequestException(e.message); }
    let cipher: string | null = null;
    if (p.api_key) {
      try { cipher = encrypt(p.api_key); } catch (e: any) { throw new BadRequestException(e.message); }
    }
    const [existing] = await this.rows("SELECT approved FROM ai_providers WHERE id=$1", [pid]);
    const approved = p.approved ?? existing?.approved ?? false;
    if (p.enabled && !approved) throw new BadRequestException("Approve the provider (terms, billing and data processing reviewed) before enabling it");
    const saved = await this.store.mutate(user.id, "ai.provider.save", async (c) => (await c.query(
      `INSERT INTO ai_providers(id,kind,base_url,model,key_ciphertext,enabled,input_usd_per_mtok,output_usd_per_mtok,daily_budget_usd,
         monthly_budget_usd,daily_request_limit,max_output_tokens,updated_by,approved,approved_by,approved_at,no_charge,priority,timeout_ms,max_retries,max_input_chars,
         daily_token_limit,monthly_token_limit)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,CASE WHEN $14 THEN $13::uuid END,CASE WHEN $14 THEN now() END,coalesce($15,false),coalesce($16,100),
         coalesce($17,30000),coalesce($18,1),coalesce($19,4000),$20,$21)
       ON CONFLICT(id) DO UPDATE SET kind=$2,base_url=$3,model=$4,key_ciphertext=coalesce($5,ai_providers.key_ciphertext),enabled=$6,
         input_usd_per_mtok=$7,output_usd_per_mtok=$8,daily_budget_usd=$9,monthly_budget_usd=$10,daily_request_limit=$11,
         max_output_tokens=$12,updated_by=$13,updated_at=now(),
         approved=$14,approved_by=CASE WHEN $14 AND NOT ai_providers.approved THEN $13::uuid WHEN $14 THEN ai_providers.approved_by END,
         approved_at=CASE WHEN $14 AND NOT ai_providers.approved THEN now() WHEN $14 THEN ai_providers.approved_at END,
         no_charge=coalesce($15,ai_providers.no_charge),priority=coalesce($16,ai_providers.priority),timeout_ms=coalesce($17,ai_providers.timeout_ms),
         max_retries=coalesce($18,ai_providers.max_retries),max_input_chars=coalesce($19,ai_providers.max_input_chars),
         daily_token_limit=CASE WHEN $22 THEN $20::int ELSE ai_providers.daily_token_limit END,
         monthly_token_limit=CASE WHEN $23 THEN $21::int ELSE ai_providers.monthly_token_limit END,
         -- A changed key, URL or model starts with a clean circuit.
         consecutive_failures=CASE WHEN $5 IS NOT NULL OR ai_providers.base_url<>$3 OR ai_providers.model<>$4 THEN 0 ELSE ai_providers.consecutive_failures END,
         breaker_open_until=CASE WHEN $5 IS NOT NULL OR ai_providers.base_url<>$3 OR ai_providers.model<>$4 THEN NULL ELSE ai_providers.breaker_open_until END
       RETURNING id,kind,base_url,model,enabled,approved,priority,(key_ciphertext IS NOT NULL) AS has_key`,
      [pid, p.kind, base, p.model, cipher, p.enabled, p.input_usd_per_mtok, p.output_usd_per_mtok, p.daily_budget_usd, p.monthly_budget_usd,
        p.daily_request_limit, p.max_output_tokens, user.id, approved, p.no_charge ?? null, p.priority ?? null, p.timeout_ms ?? null, p.max_retries ?? null,
        p.max_input_chars ?? null, p.daily_token_limit ?? null, p.monthly_token_limit ?? null,
        p.daily_token_limit !== undefined, p.monthly_token_limit !== undefined])).rows[0]);
    return saved;
  }
  // Quick management from the provider list: enable/disable, approval and priority.
  @Patch("ai/providers/:id") async manageProvider(@Req() req: Request, @Param("id") id: string, @Body() body: unknown) {
    const user = await this.auth(req, "admin");
    const v = parse(z.object({ enabled: z.boolean().optional(), approved: z.boolean().optional(), priority: z.number().int().min(1).max(1000).optional() }).strict(), body);
    const [p] = await this.rows("SELECT approved FROM ai_providers WHERE id=$1", [id]);
    if (!p) throw new BadRequestException("Unknown provider");
    const approved = v.approved ?? p.approved;
    if (v.enabled && !approved) throw new BadRequestException("Approve the provider before enabling it");
    return this.store.mutate(user.id, "ai.provider.manage", async (c) => (await c.query(
      `UPDATE ai_providers SET enabled=CASE WHEN NOT $3 THEN false ELSE coalesce($2,enabled) END,approved=$3,
         approved_by=CASE WHEN $3 AND NOT approved THEN $5::uuid WHEN $3 THEN approved_by END,approved_at=CASE WHEN $3 AND NOT approved THEN now() WHEN $3 THEN approved_at END,
         priority=coalesce($4,priority),updated_at=now(),updated_by=$5
       WHERE id=$1 RETURNING id,enabled,approved,priority`, [id, v.enabled ?? null, approved, v.priority ?? null, user.id])).rows[0]);
  }
  // Sets priorities from an ordered list (first = tried first).
  @Post("ai/providers/order") async orderProviders(@Req() req: Request, @Body() body: unknown) {
    const user = await this.auth(req, "admin");
    const { ids } = parse(z.object({ ids: z.array(z.string().regex(/^[a-z0-9-]{1,40}$/)).min(1).max(50) }).strict(), body);
    if (new Set(ids).size !== ids.length) throw new BadRequestException("Duplicate provider");
    return this.store.mutate(user.id, "ai.provider.order", async (c) => {
      const r = await c.query("UPDATE ai_providers p SET priority=o.n*10,updated_at=now(),updated_by=$2 FROM unnest($1::text[]) WITH ORDINALITY o(id,n) WHERE p.id=o.id RETURNING p.id", [ids, user.id]);
      return r.rowCount === ids.length ? { id: ids.join(","), order: ids } : null;
    });
  }
  // Connection test with synthetic data. "auth" only looks up the model (no tokens, not billable);
  // "generate" sends a fixed synthetic prompt through the normal budget reservation and zero-cost rules.
  @Post("ai/providers/:id/test") async testProvider(@Req() req: Request, @Param("id") id: string, @Body() body: unknown) {
    const user = await this.auth(req, "admin");
    const { mode } = parse(z.object({ mode: z.enum(["auth", "generate"]).default("auth") }).strict(), body ?? {});
    const [p]: Provider[] = await this.rows("SELECT * FROM ai_providers WHERE id=$1", [id]);
    if (!p) throw new BadRequestException("Unknown provider");
    if (!p.key_ciphertext) throw new BadRequestException("Store an API key first");
    const t0 = performance.now();
    let result: { ok: boolean; message: string; billable: boolean; latency_ms: number; cost_usd?: number; cost_basis?: string; text?: string };
    if (mode === "auth") {
      try {
        await checkConnection(p);
        result = { ok: true, message: `Key accepted and model ${p.model} found`, billable: false, latency_ms: Math.round(performance.now() - t0) };
      } catch (e: any) {
        const f = classify(e);
        result = { ok: false, message: f.kind === "invalid-response" ? e.message : f.message, billable: false, latency_ms: Math.round(performance.now() - t0) };
      }
    } else {
      if (!p.approved) throw new BadRequestException("Approve the provider before a generation test (it may be billed)");
      const r = await narrate(this.db, user.id, "connection-test", "synthetic", {
        only: p.id, maxOutput: 64, local: "",
        facts: { name: "Example Test Lodge", category: "Lodge", district: "Synthetic District", note: "Synthetic record for a connection test; not a real business." },
        instruction: "Reply with one short sentence confirming you can summarise this synthetic test record.",
      });
      result = r.used
        ? { ok: true, message: "Generation succeeded", billable: true, latency_ms: Math.round(performance.now() - t0), cost_usd: r.cost_usd, cost_basis: r.cost_basis, text: r.text }
        : { ok: false, message: r.attempts.map((a) => a.reason ?? a.outcome).join("; ") || r.note, billable: true, latency_ms: Math.round(performance.now() - t0) };
    }
    await this.store.mutate(user.id, "ai.provider.test." + mode, async (c) => (await c.query(
      "UPDATE ai_providers SET last_test_at=now(),last_test_ok=$2,last_test_message=$3 WHERE id=$1 RETURNING id", [id, result.ok, (mode + ": " + result.message).slice(0, 300)])).rows[0]);
    return { mode, ...result };
  }
  // Closes the circuit and clears rate limiting, e.g. after fixing a key or quota.
  @Post("ai/providers/:id/reset") async resetProvider(@Req() req: Request, @Param("id") id: string) {
    const user = await this.auth(req, "admin");
    return this.store.mutate(user.id, "ai.provider.reset", async (c) => (await c.query(
      "UPDATE ai_providers SET consecutive_failures=0,breaker_open_until=NULL,rate_limited_until=NULL WHERE id=$1 RETURNING id", [id])).rows[0]);
  }
  @Delete("ai/providers/:id/key") async deleteKey(@Req() req: Request, @Param("id") id: string) {
    const user = await this.auth(req, "admin");
    return this.store.mutate(user.id, "ai.provider.key.delete", async (c) => (await c.query(
      "UPDATE ai_providers SET key_ciphertext=NULL,enabled=false,updated_at=now(),updated_by=$2 WHERE id=$1 RETURNING id", [id, user.id])).rows[0]);
  }
  @Get("ai/usage") async aiUsage(@Req() req: Request) {
    await this.auth(req, "admin");
    const group = (trunc: string, since: string) => this.rows(`SELECT date_trunc('${trunc}',created_at)::date AS period,provider,
        count(*) FILTER (WHERE status<>'blocked')::int AS requests,count(*) FILTER (WHERE status='ok')::int AS ok,
        count(*) FILTER (WHERE status='blocked')::int AS blocked,count(*) FILTER (WHERE status='error')::int AS errors,
        count(*) FILTER (WHERE status='invalid')::int AS invalid,
        sum(input_tokens)::int AS input_tokens,sum(output_tokens)::int AS output_tokens,
        coalesce(sum(cost_usd) FILTER (WHERE cost_basis='provider-reported'),0)::float AS cost_reported_usd,
        coalesce(sum(cost_usd) FILTER (WHERE cost_basis='calculated'),0)::float AS cost_calculated_usd,
        coalesce(sum(cost_usd) FILTER (WHERE cost_basis='estimated'),0)::float AS cost_estimated_usd,
        coalesce(sum(reserved_usd) FILTER (WHERE status='reserved'),0)::float AS reserved_usd,
        coalesce(sum(CASE WHEN status='reserved' THEN reserved_usd ELSE cost_usd END),0)::float AS cost_usd
      FROM ai_usage WHERE created_at>=${since} GROUP BY 1,2 ORDER BY 1 DESC,2`);
    const [daily, monthly] = await Promise.all([group("day", "now()-interval '31 days'"), group("month", "date_trunc('month',now())-interval '11 months'")]);
    const recent = await this.rows(`SELECT id,request_id,provider,model,purpose,status,error,error_kind,input_tokens,output_tokens,cost_usd,cost_basis,
      reserved_usd,latency_ms,attempts,fields,created_at FROM ai_usage ORDER BY id DESC LIMIT 50`);
    return { daily, monthly, recent };
  }

  // ---------- Data sources ----------
  @Get("sources") async sources(@Req() req: Request) {
    await this.auth(req);
    const providers = await this.rows(`SELECT p.id,p.kind,p.terms,p.approval,p.valid_until,p.enabled,p.daily_limit,
        coalesce((SELECT requests FROM provider_usage u WHERE u.provider=p.id AND u.day=current_date),0) AS used_today,
        (SELECT max(created_at) FROM discovery_jobs j WHERE j.provider=p.id) AS last_used,
        (SELECT count(*)::int FROM discovery_jobs j WHERE j.provider=p.id AND state='failed' AND created_at>=now()-interval '7 days') AS failures_week
      FROM discovery_providers p ORDER BY p.id`);
    const datasets = await this.rows(`SELECT a.district,v.snapshot,v.source_url,v.md5,a.activated_at,(v.metrics->>'properties')::int AS properties,
        v.metrics->>'attribution' AS attribution FROM geo_district_active a JOIN geo_versions v ON v.hash=a.version ORDER BY a.district`);
    const status = (p: any) => !p.enabled ? "disabled" : p.valid_until && new Date(p.valid_until) < new Date() ? "expired"
      : p.kind === "synthetic" ? "test-only" : p.kind === "geofabrik" && !datasets.length ? "no-data" : "operational";
    return {
      providers: providers.map((p) => ({ ...p, status: status(p), remaining_today: p.enabled ? p.daily_limit - p.used_today : null })),
      datasets, future: FUTURE_SOURCES,
      policy: { overpass_live: process.env.OVERPASS_ENABLED === "true" ? "enabled-by-env" : "disabled", downloads: (await this.setting("research.allow_download")) === true },
    };
  }

  // ---------- System monitoring ----------
  @Get("system") async systemStatus(@Req() req: Request) {
    await this.auth(req, "admin");
    return system(this.db, this.store.queue);
  }

  // ---------- Activity ----------
  @Get("activity") async activity(@Req() req: Request, @Query() q: unknown, @Res({ passthrough: true }) res: Response) {
    const user = await this.auth(req, "read");
    const f = parse(z.object({ action: text(60).optional(), actor: text(254).optional(), page, size, format: z.enum(["json", "csv"]).default("json") }), q);
    if (user.role !== "admin" && f.actor) throw new ForbiddenException();
    const limit = f.format === "csv" ? 10000 : f.size;
    // Non-admins see only their own actions.
    const rows = await this.rows(`SELECT a.id,a.recorded_at,a.action,a.target,u.email AS actor,count(*) OVER()::int AS total
      FROM audit a LEFT JOIN users u ON u.id=a.actor
      WHERE ($1::text IS NULL OR a.action LIKE $1||'%') AND ($2::text IS NULL OR u.email=$2) AND ($3::boolean OR a.actor=$4)
      ORDER BY a.id DESC LIMIT $5 OFFSET $6`,
      [f.action ?? null, f.actor ?? null, user.role === "admin", user.id, limit, f.format === "csv" ? 0 : (f.page - 1) * f.size]);
    if (f.format === "csv") return sendCsv(res, "activity", rows, ["recorded_at", "actor", "action", "target"]);
    const geo = user.role === "admin" ? await this.rows("SELECT id,started,finished,operation,status,detail->>'district' AS district FROM geo_history ORDER BY id DESC LIMIT 20") : [];
    return { rows, total: rows[0]?.total ?? 0, page: f.page, size: f.size, datasets: geo };
  }

  // ---------- Notifications ----------
  @Get("notifications") async notifications(@Req() req: Request) {
    const user = await this.auth(req);
    const rows = await this.rows(`SELECT n.*,EXISTS(SELECT 1 FROM notification_reads r WHERE r.notification_id=n.id AND r.user_id=$1) AS read
      FROM notifications n WHERE ${audience(user.role)} ORDER BY n.id DESC LIMIT 100`, [user.id]);
    return { rows, unread: rows.filter((r) => !r.read).length };
  }
  @Post("notifications/read") async readNotifications(@Req() req: Request, @Body() body: unknown) {
    const user = await this.auth(req);
    const { ids } = parse(z.object({ ids: z.array(z.number().int().positive()).max(500).optional() }).strict(), body ?? {});
    const r = await this.db.query(`INSERT INTO notification_reads(notification_id,user_id) SELECT n.id,$1 FROM notifications n
      WHERE ${audience(user.role)} AND ($2::bigint[] IS NULL OR n.id=ANY($2)) ON CONFLICT DO NOTHING`, [user.id, ids ?? null]);
    return { marked: r.rowCount };
  }

  // ---------- User management ----------
  @Get("users") async users(@Req() req: Request) {
    await this.auth(req, "admin");
    return this.rows(`SELECT u.id,u.email,u.role,u.active,u.created_at,u.last_login_at,
      (SELECT count(*)::int FROM sessions s WHERE s.user_id=u.id AND s.expires_at>now()) AS sessions FROM users u ORDER BY u.email`);
  }
  @Post("users") async createUser(@Req() req: Request, @Body() body: unknown) {
    const admin = await this.auth(req, "admin");
    const u = parse(z.object({ email: z.string().trim().email().max(254).toLowerCase(), password: z.string().min(12).max(128), role: z.enum(["admin", "sales", "viewer"]) }).strict(), body);
    const password = await hash(u.password);
    return this.store.mutate(admin.id, "user.create", async (c) => (await c.query(
      "INSERT INTO users(email,password_hash,role) VALUES($1,$2,$3) RETURNING id,email,role,active,created_at", [u.email, password, u.role])).rows[0]);
  }
  @Patch("users/:id") async updateUser(@Req() req: Request, @Param("id") id: string, @Body() body: unknown) {
    const admin = await this.auth(req, "admin");
    const target = parse(uuid, id);
    const u = parse(z.object({ role: z.enum(["admin", "sales", "viewer"]).optional(), active: z.boolean().optional(), password: z.string().min(12).max(128).optional() })
      .strict().refine((v) => Object.keys(v).length > 0), body);
    if (target === admin.id && (u.active === false || (u.role && u.role !== "admin")))
      throw new BadRequestException("You cannot demote or deactivate your own account");
    const password = u.password ? await hash(u.password) : null;
    return this.store.mutate(admin.id, "user.update", async (c) => {
      // Serialize admin changes so two concurrent demotions cannot remove the last admin.
      await c.query("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE");
      const row = (await c.query(`UPDATE users SET role=coalesce($2,role),active=coalesce($3,active),password_hash=coalesce($4,password_hash)
        WHERE id=$1 RETURNING id,email,role,active`, [target, u.role ?? null, u.active ?? null, password])).rows[0];
      const admins = (await c.query("SELECT count(*)::int AS n FROM users WHERE role='admin' AND active")).rows[0].n;
      if (admins < 1) throw new BadRequestException("At least one active admin is required");
      // Role, password or status changes end existing sessions for that user.
      if (row) await c.query("DELETE FROM sessions WHERE user_id=$1", [target]);
      return row;
    });
  }

  // ---------- Reports ----------
  @Get("reports") async reportRuns(@Req() req: Request) {
    await this.auth(req);
    const runs = await this.rows("SELECT r.id,r.kind,r.params,r.created_at,r.delivery,r.delivery_detail,u.email AS created_by FROM report_runs r LEFT JOIN users u ON u.id=r.created_by ORDER BY r.created_at DESC LIMIT 100");
    const schedules = await this.rows("SELECT * FROM report_schedules ORDER BY created_at");
    const [email] = await this.rows("SELECT (SELECT value FROM settings WHERE key='reports.email_delivery_enabled') AS enabled,(SELECT value FROM settings WHERE key='reports.email') AS config");
    return { kinds: REPORT_KINDS, runs, schedules, email: { ...email, transport: "not-implemented" } };
  }
  @Post("reports") async runReport(@Req() req: Request, @Body() body: unknown) {
    const user = await this.auth(req, "write");
    const f = parse(z.object({ kind: z.enum(REPORT_KINDS), days: z.number().int().min(1).max(366).optional() }).strict(), body);
    const content = await build(this.db, this.store.queue, f.kind, f.days);
    return this.store.mutate(user.id, "report." + f.kind, async (c) => (await c.query(
      "INSERT INTO report_runs(kind,params,content,created_by) VALUES($1,$2,$3,$4) RETURNING *", [f.kind, { days: f.days ?? null }, content, user.id])).rows[0]);
  }
  @Get("reports/:id") async report(@Req() req: Request, @Param("id") id: string, @Query() q: unknown, @Res({ passthrough: true }) res: Response) {
    await this.auth(req);
    const { format } = parse(z.object({ format: z.enum(["json", "csv"]).default("json") }), q);
    const [r] = await this.rows("SELECT * FROM report_runs WHERE id=$1", [parse(uuid, id)]);
    if (!r) throw new BadRequestException("Unknown report");
    if (format === "csv") return sendCsv(res, r.kind, r.content.rows ?? []);
    return r;
  }
  @Post("reports/schedules") async createReportSchedule(@Req() req: Request, @Body() body: unknown) {
    const user = await this.auth(req, "admin");
    const s = parse(z.object({ kind: z.enum(REPORT_KINDS), frequency: z.enum(["daily", "weekly"]), recipients: z.array(z.string().email().max(254)).max(20).default([]), enabled: z.boolean().default(false) }).strict(), body);
    return this.store.mutate(user.id, "report.schedule.create", async (c) => (await c.query(
      "INSERT INTO report_schedules(kind,frequency,recipients,enabled,created_by) VALUES($1,$2,$3,$4,$5) RETURNING *", [s.kind, s.frequency, s.recipients, s.enabled, user.id])).rows[0]);
  }
  @Patch("reports/schedules/:id") async updateReportSchedule(@Req() req: Request, @Param("id") id: string, @Body() body: unknown) {
    const user = await this.auth(req, "admin");
    const s = parse(z.object({ enabled: z.boolean().optional(), recipients: z.array(z.string().email().max(254)).max(20).optional(), frequency: z.enum(["daily", "weekly"]).optional() }).strict(), body);
    return this.store.mutate(user.id, "report.schedule.update", async (c) => (await c.query(
      "UPDATE report_schedules SET enabled=coalesce($2,enabled),recipients=coalesce($3,recipients),frequency=coalesce($4,frequency) WHERE id=$1 RETURNING *",
      [parse(uuid, id), s.enabled ?? null, s.recipients ?? null, s.frequency ?? null])).rows[0]);
  }
  @Delete("reports/schedules/:id") async deleteReportSchedule(@Req() req: Request, @Param("id") id: string) {
    const user = await this.auth(req, "admin");
    return this.store.mutate(user.id, "report.schedule.delete", async (c) => (await c.query("DELETE FROM report_schedules WHERE id=$1 RETURNING id", [parse(uuid, id)])).rows[0]);
  }
}

function audience(role: string) {
  return role === "admin" ? "true" : role === "sales" ? "n.audience IN ('viewer','sales')" : "n.audience='viewer'";
}

// Report scheduler: one API instance at a time (advisory lock 71824) builds due scheduled reports.
// Email is never sent: delivery is recorded as 'disabled' (switch off) or 'not-implemented' (no SMTP transport).
export async function runDueReports(store: Storage) {
  const c = await store.db.connect();
  try {
    if (!(await c.query("SELECT pg_try_advisory_lock(71824) AS ok")).rows[0].ok) return 0;
    try {
      const due = (await c.query("SELECT * FROM report_schedules WHERE enabled AND next_run_at<=now() ORDER BY next_run_at LIMIT 10")).rows;
      const enabled = (await c.query("SELECT value FROM settings WHERE key='reports.email_delivery_enabled'")).rows[0]?.value === true;
      for (const s of due) {
        const content = await build(store.db, store.queue, s.kind as ReportKind, s.frequency === "weekly" ? 7 : 1);
        const delivery = !s.recipients.length ? "not-requested" : enabled ? "not-implemented" : "disabled";
        const detail = delivery === "disabled" ? "Email delivery is switched off in Settings."
          : delivery === "not-implemented" ? "No SMTP transport is built yet; the report is stored only." : null;
        await c.query("INSERT INTO report_runs(kind,params,content,schedule_id,delivery,delivery_detail) VALUES($1,$2,$3,$4,$5,$6)",
          [s.kind, { days: s.frequency === "weekly" ? 7 : 1, scheduled: true }, content, s.id, delivery, detail]);
        await c.query(`UPDATE report_schedules SET last_run_at=now(),
          next_run_at=greatest(next_run_at+CASE WHEN frequency='weekly' THEN interval '7 days' ELSE interval '1 day' END,now()) WHERE id=$1`, [s.id]);
        await c.query("INSERT INTO notifications(level,title,body,link,audience) VALUES('info',$1,$2,'#/reports','sales')",
          [`Scheduled report ready: ${s.kind}`, detail ?? ""]);
      }
      return due.length;
    } finally {
      await c.query("SELECT pg_advisory_unlock(71824)");
    }
  } finally {
    c.release();
  }
}
export function scheduleReports(store: Storage) {
  if (process.env.REPORT_SCHEDULER === "false") return;
  const timer = setInterval(() => void runDueReports(store).catch((e) => console.error("report scheduler:", e?.message)), 60_000);
  timer.unref();
}
