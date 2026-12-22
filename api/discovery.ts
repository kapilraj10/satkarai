import {Geofabrik} from "./geofabrik"
import { Pool, PoolClient } from "pg";
import { Queue, Worker, Job } from "bullmq";
import Redis from "ioredis";
import { BadRequestException, HttpException } from "@nestjs/common";
import { Filters, lookup } from "./providers";
import { providerFailure } from "./response";
import { listing } from "./sources";

import { configuration, terms } from "./osm";
// Only the SHA-256 digest produced by configuration() is interpolated.
const osmConfig = configuration();
const enabled = `enabled AND ((kind='geofabrik' AND id='geofabrik-nepal' AND EXISTS(SELECT 1 FROM geo_district_active)) OR (id='sandbox' AND kind='synthetic') OR
(id='osm-nepal' AND kind='osm' AND valid_until>=current_date AND terms='${terms}' AND approval='${osmConfig?.approval ?? ""}' AND ${!!osmConfig}) OR
(kind IN ('directory','dataset','licensed-search','website') AND valid_until>=current_date
 AND terms LIKE 'https://%' AND approval ~ '^[0-9a-f]{64}$' AND id ~ '^[a-z0-9-]{1,64}$'))`;
const active = "state IN ('queued','running','retrying')";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
export class Discovery {
  connection: Redis;
  worker: Worker;
  constructor(
    private db: Pool,
    private queue: Queue,
    redis: Redis,
  ) {
    this.connection = redis.duplicate({
      maxRetriesPerRequest: null,
      commandTimeout: undefined,
    });
    this.worker = new Worker(queue.name, (job) => this.process(job), {
      connection: this.connection,
      concurrency: 1,
      limiter: { max: 2, duration: 1000 },
      maxStalledCount: 1,
    });
    this.worker.on("error", () =>
      console.error("Discovery worker connection error"),
    );
    this.worker.on("failed", (job) => {
      if (job && job.attemptsMade >= 3)
        void this.fail(job.id!).catch(() =>
          console.error("Job status unavailable"),
        );
    });
  }
  async fail(id: string) {
    await this.db.query(
      `UPDATE discovery_jobs SET state='failed',error='Provider unavailable or invalid input' WHERE id=$1 AND ${active}`,
      [id],
    );
  }
  async options() {
    const locations = (
      await this.db.query(
        "SELECT province,district,municipality FROM locations ORDER BY 1,2,3",
      )
    ).rows;
    const providers = (
      await this.db.query(
        `SELECT id,kind,terms,daily_limit, CASE WHEN kind='geofabrik' THEN (SELECT json_agg(json_build_object('district',a.district,'version',a.version,'snapshot',v.snapshot,'categories',v.metrics->'categories','source_url',v.source_url) ORDER BY a.district) FROM geo_district_active a JOIN geo_versions v ON v.hash=a.version) END AS datasets FROM discovery_providers WHERE ${enabled} ORDER BY (id='sandbox') DESC,id`,
      )
    ).rows;
    return { locations, providers };
  }
  async create(c: PoolClient, actor: string, f: Filters) {
    if (!f.custom && !(await this.places(f, c)).length)
      throw new BadRequestException("Unknown location");
    await c.query("SELECT pg_advisory_xact_lock(71822)");
    const p = (
      await c.query(
        `SELECT * FROM discovery_providers WHERE id=$1 AND ${enabled} FOR UPDATE`,
        [f.provider],
      )
    ).rows[0];
    if (!p) throw new BadRequestException("Provider unavailable");
    if (p.kind === "osm" && !f.district)
      throw new BadRequestException("Choose a Nepal district");
    if(p.kind==="geofabrik"&&!f.province)throw new BadRequestException("Select a province for offline discovery")
    if(p.kind==="geofabrik"){
      // Datasets are per district: never report "no matches" for an area or category never processed.
      if(!f.district)throw new BadRequestException("Choose a district for offline discovery")
      const d=(await c.query("SELECT v.metrics->'categories' AS categories FROM geo_district_active a JOIN geo_versions v ON v.hash=a.version WHERE a.district=$1",[f.district])).rows[0]
      if(!d)throw new BadRequestException("No processed map dataset for "+f.district+" yet. See Geographic Coverage.")
      const missing=f.categories.filter((k:string)=>Array.isArray(d.categories)&&!d.categories.includes(k))
      if(missing.length)throw new BadRequestException("The "+f.district+" dataset does not include "+missing.join(", "))
    }
    if(p.kind==="osm"&&f.categories.every(k=>k==="Cafe"||k==="Restaurant"))throw new BadRequestException("Use offline discovery for dining")
    const counts = (
      await c.query(
        `SELECT count(*) FILTER(WHERE provider=$1 AND created_at>=current_date) used,count(*) FILTER(WHERE ${active}) pending FROM discovery_jobs`,
        [p.id],
      )
    ).rows[0];
    if (+counts.used >= p.daily_limit || +counts.pending >= 10)
      throw new HttpException("Daily quota or queue limit reached", 429);
    return (
      await c.query(
        "INSERT INTO discovery_jobs(actor,provider,filters,approval,dataset_version) VALUES($1,$2,$3,$4,CASE WHEN $2='geofabrik-nepal' THEN (SELECT version FROM geo_district_active WHERE district=$3::jsonb->>'district') END) RETURNING *",
        [actor, p.id, f, p.approval],
      )
    ).rows[0];
  }
  async enqueue(id: string) {
    try {
      await this.queue.add(
        "discover",
        { id },
        {
          jobId: id,
          attempts: 3,
          backoff: { type: "exponential", delay: 500 },
          removeOnComplete: 100,
          removeOnFail: 100,
        },
      );
    } catch {
      await this.fail(id);
      throw new HttpException("Queue unavailable", 503);
    }
  }
  async places(f: Filters, c: PoolClient | Pool = this.db) {
    return (
      await c.query(
        `SELECT * FROM locations WHERE province=$1 AND ($2::text IS NULL OR district=$2) AND ($3::text IS NULL OR municipality=$3) ORDER BY id`,
        [f.province, f.district, f.municipality],
      )
    ).rows;
  }
  async process(job: Job) {
    const id = job.data.id;
    const row = (
      await this.db.query(
        `UPDATE discovery_jobs SET state='running',attempts=attempts+1,error=NULL WHERE id=$1 AND ${active} RETURNING *`,
        [id],
      )
    ).rows[0];
    if (!row) return;
    try {
      const provider = (
        await this.db.query(
          `SELECT * FROM discovery_providers WHERE id=$1 AND ${enabled}`,
          [row.provider],
        )
      ).rows[0];
      if (!provider || provider.approval !== row.approval) throw Error();
      if (provider.kind === "licensed-search" || provider.kind === "osm") {
        const quota = await this.db.query(
          `INSERT INTO provider_usage(provider,day,requests) VALUES($1,current_date,1)
        ON CONFLICT(provider,day) DO UPDATE SET requests=provider_usage.requests+1 WHERE provider_usage.requests<$2`,
          [provider.id, provider.daily_limit],
        );
        if (!quota.rowCount) throw Error("quota");
      }
      const indexed=provider.kind==="geofabrik"?await new Geofabrik(this.db).search(row.filters,row.dataset_version):null
      if(indexed)await this.db.query("UPDATE discovery_jobs SET match_count=$2 WHERE id=$1",[id,indexed.total])
      const rows = indexed?.rows??await lookup(
        row.filters,
        await this.places(row.filters),
        provider,
      );
      for (let i = 0; i < rows.length; i += 5) {
        if (provider.kind === "synthetic") await wait(140);
        const batch = rows.slice(i, i + 5);
        const progress = Math.floor(((i + batch.length) * 99) / rows.length);
        const change = await this.db.query(
          `WITH current_job AS (
 UPDATE discovery_jobs SET progress=$2 WHERE id=$1 AND state='running'
 AND EXISTS(SELECT 1 FROM discovery_providers WHERE id=provider AND discovery_providers.approval=discovery_jobs.approval AND ${enabled}) RETURNING id)
 INSERT INTO discovery_results(job_id,name,city,address,province,district,category,email,phone,website,verification,sources,longitude,latitude)
 SELECT id,r.* FROM current_job CROSS JOIN jsonb_to_recordset($3) AS r(name text,city text,address text,province text,district text,category text,email text,phone text,website text,verification text,sources text[],longitude float8,latitude float8)
 ON CONFLICT DO NOTHING`,
          [id, progress, JSON.stringify(batch)],
        );
        if (!change.rowCount) {
          const state = (
            await this.db.query(
              "SELECT state FROM discovery_jobs WHERE id=$1",
              [id],
            )
          ).rows[0]?.state;
          if (state === "cancelled") return;
          if (
            !(
              await this.db.query(
                `SELECT 1 FROM discovery_providers WHERE id=$1 AND ${enabled}`,
                [provider.id],
              )
            ).rowCount
          )
            throw Error();
        }
        await job.updateProgress(progress);
      }
      const completed = await this.db.query(
        "UPDATE discovery_jobs SET state='completed',progress=100 WHERE id=$1 AND state='running' AND EXISTS(SELECT 1 FROM discovery_providers p WHERE p.id=provider AND p.enabled AND p.approval=discovery_jobs.approval AND (p.kind IN ('synthetic','geofabrik') OR p.valid_until>=current_date))",
        [id],
      );
      if (
        !completed.rowCount &&
        (
          await this.db.query("SELECT state FROM discovery_jobs WHERE id=$1", [
            id,
          ])
        ).rows[0]?.state !== "cancelled"
      )
        throw Error();
    } catch (error) {
      await this.db.query(
        `UPDATE discovery_jobs SET state=$2,error=$3 WHERE id=$1 AND ${active}`,
        [
          id,
          job.attemptsMade >= 2 ? "failed" : "retrying",
          providerFailure(error),
        ],
      );
      throw Error("Discovery failed");
    }
  }
  async results(
    id: string,
    page: number,
    q: string,
    category?: string,
    verification?: string,
  ) {
    const rows = (
      await this.db.query(
        `SELECT *,count(*) OVER()::int AS total FROM discovery_results WHERE job_id=$1
 AND position(lower($2) in lower(name||' '||city||' '||address))>0
 AND ($3::text IS NULL OR category=$3) AND ($4::text IS NULL OR verification=$4)
 ORDER BY name,address,id LIMIT 10 OFFSET $5`,
        [id, q, category, verification, (page - 1) * 10],
      )
    ).rows;
    return { rows, total: rows[0]?.total ?? 0 };
  }
  async import(c: PoolClient, id: string, ids: string[]) {
    const records = (
      await c.query(
        `SELECT r.*,j.provider,j.dataset_version,p.kind FROM discovery_results r JOIN discovery_jobs j ON j.id=r.job_id
 JOIN (SELECT * FROM discovery_providers WHERE ${enabled}) p ON p.id=j.provider AND p.approval=j.approval
 WHERE j.id=$1 AND j.state='completed' AND r.id=ANY($2::uuid[]) AND r.lead_id IS NULL ORDER BY r.id FOR UPDATE OF r FOR SHARE OF p`,
        [id, ids],
      )
    ).rows;
    if (records.length !== ids.length)
      throw new BadRequestException("Review selection or provider status");
    const imported = [];
    for (const r of records) {
      if (
        r.kind !== "synthetic" && r.kind!=="geofabrik" &&
        r.sources.some(
          (url: string) => !listing.shape.source.safeParse(url).success,
        )
      )
        throw new BadRequestException("Source disabled");
      if(r.kind==="geofabrik" && !r.sources.every((url:string)=>/^https:\/\/www\.openstreetmap\.org\/(node|way|relation)\/\d+$/.test(url)))throw new BadRequestException("Invalid map source")
      const lead = (
        await c.query(
          `INSERT INTO leads(name,city,address,source,category,province,district,website,verification,last_discovered_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
 ON CONFLICT(lower(name),lower(city),lower(address)) DO UPDATE SET
 last_discovered_at=greatest(leads.last_discovered_at,excluded.last_discovered_at),
 category=coalesce(leads.category,excluded.category),province=coalesce(leads.province,excluded.province),
 district=coalesce(leads.district,excluded.district),website=coalesce(leads.website,excluded.website),
 verification=coalesce(leads.verification,excluded.verification)
 WHERE leads.district IS NULL OR leads.district IS NOT DISTINCT FROM excluded.district RETURNING id`,
          [
            r.name,
            r.city,
            r.address,
            r.sources[0],
            r.category,
            r.province || null,
            r.district || null,
            r.website,
            r.verification,
            r.discovered_at,
          ],
        )
      ).rows[0];
      if (!lead) throw new BadRequestException("Conflicting branch");
      for (const url of r.sources) {
        const saved = await c.query(
          `INSERT INTO lead_sources(url,lead_id,provider,observed_at,longitude,latitude,dataset_version) VALUES($1,$2,$3,$4,$5,$6,$7)
 ON CONFLICT(url) DO UPDATE SET observed_at=greatest(lead_sources.observed_at,excluded.observed_at),provider=excluded.provider,longitude=coalesce(excluded.longitude,lead_sources.longitude),latitude=coalesce(excluded.latitude,lead_sources.latitude),dataset_version=coalesce(excluded.dataset_version,lead_sources.dataset_version)
 WHERE lead_sources.lead_id=excluded.lead_id`,
          [url, lead.id, r.provider, r.discovered_at,r.longitude,r.latitude,r.dataset_version],
        );
        if (!saved.rowCount)
          throw new BadRequestException("Conflicting listing");
      }
      for (const [channel, value] of [
        ["email", r.email],
        ["sms", r.phone],
      ])
        if (value)
          await c.query(
            `INSERT INTO business_contacts(lead_id,channel,destination,source,observed_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
            [lead.id, channel, value, r.sources[0], r.discovered_at],
          );
      await c.query("UPDATE discovery_results SET lead_id=$1 WHERE id=$2", [
        lead.id,
        r.id,
      ]);
      imported.push(lead.id);
    }
    return { id, imported };
  }
}
