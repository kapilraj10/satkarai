// Report builders. Each report has a summary object and one main table (rows) used for CSV.
import { Pool } from "pg";
import { Queue } from "bullmq";
import { system } from "./monitor";

export const REPORT_KINDS = ["daily-discovery", "weekly-intelligence", "new-businesses", "district-coverage", "lead-pipeline", "system-health"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

export const coverageSql = `
 WITH muni AS (
  SELECT l.province,l.district,count(*)::int AS municipalities,
   count(c.relation)::int AS mapped, count(*) FILTER (WHERE c.name_check='review')::int AS review
  FROM locations l LEFT JOIN geo_crosswalk c USING(province,district,municipality)
  GROUP BY l.province,l.district)
 SELECT m.*, a.version, v.snapshot, v.source_url, a.activated_at,
  (v.metrics->>'properties')::int AS properties, (v.metrics->>'truncated')::boolean AS truncated,
  v.metrics->'categories' AS categories,
  (SELECT state FROM research_jobs j WHERE j.district=m.district ORDER BY created_at DESC LIMIT 1) AS last_job_state,
  CASE WHEN a.version IS NOT NULL THEN 'processed'
       WHEN m.mapped < m.municipalities THEN 'unsupported'
       WHEN m.review > 0 THEN 'needs-review' ELSE 'ready' END AS status
 FROM muni m LEFT JOIN geo_district_active a ON a.district=m.district LEFT JOIN geo_versions v ON v.hash=a.version
 ORDER BY m.province,m.district`;

export async function build(db: Pool, queue: Queue, kind: ReportKind, days?: number) {
  const q = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows;
  const span = days ?? (kind === "weekly-intelligence" ? 7 : 1);
  const since = `now() - make_interval(days => $1::int)`;
  switch (kind) {
    case "daily-discovery":
    case "weekly-intelligence": {
      const jobs = await q(`SELECT provider,state,count(*)::int AS jobs FROM discovery_jobs WHERE created_at>=${since} GROUP BY 1,2 ORDER BY 1,2`, [span]);
      const research = await q(`SELECT district,state,finished_at,(result->>'properties')::int AS properties,
        (result->>'added')::int AS added,(result->>'peak_rss_mib')::float AS peak_rss_mib,error
        FROM research_jobs WHERE created_at>=${since} ORDER BY created_at DESC LIMIT 200`, [span]);
      const [leads] = await q(`SELECT count(*)::int AS new_leads,
        count(*) FILTER (WHERE review_status='approved')::int AS approved FROM leads WHERE created_at>=${since}`, [span]);
      const summary: any = { period_days: span, discovery_jobs: jobs, ...leads,
        research_completed: research.filter((r) => r.state === "completed").length,
        research_failed: research.filter((r) => r.state === "failed").length };
      if (kind === "weekly-intelligence") {
        summary.top_districts = await q(`SELECT l.district,count(*)::int AS properties FROM geo_properties p
          JOIN geo_district_active a ON a.version=p.version JOIN locations l ON l.id=p.location_id
          GROUP BY 1 ORDER BY 2 DESC LIMIT 10`);
        summary.ai = (await q(`SELECT count(*)::int AS requests,coalesce(sum(cost_usd),0)::float AS cost_usd
          FROM ai_usage WHERE created_at>=${since}`, [span]))[0];
      }
      return { summary, rows: research };
    }
    case "new-businesses": {
      // First appearance of each map object across dataset versions, within the period.
      const rows = await q(`WITH first AS (
          SELECT p.osm_type,p.osm_id,min(v.created_at) AS first_seen FROM geo_properties p
          JOIN geo_versions v ON v.hash=p.version GROUP BY 1,2)
        SELECT p.name,p.category,l.municipality,l.district,l.province,p.address,f.first_seen,
          'https://www.openstreetmap.org/'||p.osm_type||'/'||p.osm_id AS source
        FROM first f JOIN geo_district_active a ON true
        JOIN geo_properties p ON p.version=a.version AND p.osm_type=f.osm_type AND p.osm_id=f.osm_id
        JOIN locations l ON l.id=p.location_id
        WHERE f.first_seen>=${since} ORDER BY f.first_seen DESC,p.name LIMIT 2000`, [span]);
      return { summary: { period_days: span, new_businesses: rows.length }, rows };
    }
    case "district-coverage": {
      const rows = await q(coverageSql);
      const count = (s: string) => rows.filter((r) => r.status === s).length;
      return { summary: { districts: rows.length, processed: count("processed"), ready: count("ready"),
        needs_review: count("needs-review"), unsupported: count("unsupported"),
        properties: rows.reduce((s, r) => s + (r.properties ?? 0), 0) }, rows };
    }
    case "lead-pipeline": {
      const rows = await q(`SELECT coalesce(district,'(unknown)') AS district,coalesce(category,'(unknown)') AS category,
        count(*)::int AS leads, count(*) FILTER (WHERE review_status='pending')::int AS pending,
        count(*) FILTER (WHERE review_status='approved')::int AS approved,
        count(*) FILTER (WHERE review_status='rejected')::int AS rejected,
        count(*) FILTER (WHERE stage='qualified')::int AS qualified, count(*) FILTER (WHERE stage='won')::int AS won,
        count(*) FILTER (WHERE stage='lost')::int AS lost FROM leads GROUP BY 1,2 ORDER BY 3 DESC`);
      const total = rows.reduce((s, r) => s + r.leads, 0);
      const won = rows.reduce((s, r) => s + r.won, 0);
      return { summary: { leads: total, won, win_rate: total ? Math.round((won / total) * 1000) / 10 : null }, rows };
    }
    case "system-health": {
      const s = await system(db, queue);
      const rows = [
        { metric: "database", value: s.database.ok ? "ok" : "down" },
        { metric: "database_size_bytes", value: s.database.size_bytes },
        { metric: "discovery_queue_failed", value: s.discovery_queue.failed ?? null },
        { metric: "worker_state", value: s.worker?.state ?? null },
        { metric: "worker_online", value: s.worker?.online ?? null },
        { metric: "api_rss_bytes", value: s.memory.api_rss_bytes },
        { metric: "container_memory_bytes", value: s.memory.container_current_bytes },
        { metric: "ai_cost_month_usd", value: s.ai?.[0]?.cost_month_usd ?? null },
        { metric: "uptime_seconds", value: s.uptime_seconds },
      ];
      return { summary: s, rows };
    }
  }
}
