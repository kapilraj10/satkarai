// Metric collection for the monitoring collector (api/collector.ts runs it in a loop).
// Host metrics come from read-only procfs/sysfs (HOST_PROC, HOST_SYS, HOST_ETC point at the host's
// copies inside the container); container metrics come only from the restricted docker-metrics
// service. A value that cannot be measured is null and shown as "Unavailable", never 0.
import { existsSync } from "node:fs";
import { readFile, readdir, lstat, statfs } from "node:fs/promises";
import { Resolver } from "node:dns/promises";
import { connect } from "node:net";
import { hostname as osHostname } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";

const PROC = process.env.HOST_PROC || "/proc";
const SYS = process.env.HOST_SYS || "/sys";
const ETC = process.env.HOST_ETC || "/etc";
const IN_CONTAINER = existsSync("/.dockerenv");
// Native runs read the host directly; inside a container only when the host's /proc is mounted.
export const HOST_SCOPE = !IN_CONTAINER || !!process.env.HOST_PROC;
// /proc/net/dev is per network namespace: PID 1 of the host procfs is in the host namespace.
const NET_DEV = process.env.HOST_NET_DEV || (PROC === "/proc" ? "/proc/net/dev" : join(PROC, "1/net/dev"));

type Num = number | null;
const round = (v: Num, d = 1) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
async function read(path: string) {
  try { return await readFile(path, "utf8"); } catch { return null; }
}

// ---------- Server information ----------
export async function serverInfo() {
  const [hostFile, osRelease, kernel, cpuinfo, uptime] = await Promise.all([
    read(join(ETC, "hostname")), read(join(ETC, "os-release")), read(join(PROC, "sys/kernel/osrelease")),
    read(join(PROC, "cpuinfo")), read(join(PROC, "uptime")),
  ]);
  // Inside a container without the host's /etc mounted, os.hostname() is the container id: not reported.
  const hostname = hostFile?.trim() || (!IN_CONTAINER ? osHostname() : null);
  const os = osRelease?.match(/^PRETTY_NAME="?([^"\n]*)"?/m)?.[1] ?? null;
  let model: string | null = null, logical: Num = null, physical: Num = null;
  if (cpuinfo) {
    const blocks = cpuinfo.split(/\n\s*\n/).filter((b) => /^processor\s*:/m.test(b));
    logical = blocks.length || null;
    model = cpuinfo.match(/^(?:model name|Hardware|cpu model)\s*:\s*(.+)$/m)?.[1]?.trim() ?? null;
    const cores = new Set(blocks.map((b) => {
      const p = b.match(/^physical id\s*:\s*(\d+)/m)?.[1], c = b.match(/^core id\s*:\s*(\d+)/m)?.[1];
      return p !== undefined && c !== undefined ? p + ":" + c : null;
    }));
    physical = cores.has(null) || cores.size === 0 ? null : cores.size;
  }
  const up = uptime ? Number(uptime.split(" ")[0]) : null;
  const arch = ({ x64: "x86_64", arm64: "aarch64", arm: "armv7l", ia32: "i686" } as Record<string, string>)[process.arch] ?? process.arch;
  return {
    hostname, os, kernel: kernel?.trim() ?? null, cpu_model: model, cores_physical: physical, cores_logical: logical, arch,
    uptime_seconds: up === null ? null : Math.round(up),
    boot_time: up === null ? null : new Date(Date.now() - up * 1000).toISOString(),
  };
}

// ---------- CPU ----------
type CpuTimes = { total: number; idle: number; iowait: number; steal: number };
async function cpuTimes(): Promise<CpuTimes[] | null> {
  const s = await read(join(PROC, "stat"));
  if (!s) return null;
  return s.split("\n").filter((l) => /^cpu\d*\s/.test(l)).map((l) => {
    const v = l.trim().split(/\s+/).slice(1).map(Number); // user nice system idle iowait irq softirq steal
    return { total: v.slice(0, 8).reduce((a, b) => a + b, 0), idle: v[3] + (v[4] || 0), iowait: v[4] || 0, steal: v[7] || 0 };
  });
}
const share = (a: CpuTimes, b: CpuTimes, f: (t: CpuTimes) => number) => {
  const dt = b.total - a.total;
  return dt > 0 ? (100 * (f(b) - f(a))) / dt : null;
};
async function temperature() {
  let best: { c: number; sensor: string } | null = null;
  const consider = (c: number, sensor: string) => { if (c > 0 && c < 130 && (!best || c > best.c)) best = { c, sensor }; };
  try {
    for (const z of (await readdir(join(SYS, "class/thermal"))).filter((n) => n.startsWith("thermal_zone"))) {
      const t = await read(join(SYS, "class/thermal", z, "temp"));
      if (t) consider(Number(t) / 1000, ((await read(join(SYS, "class/thermal", z, "type"))) || z).trim());
    }
  } catch {}
  try {
    for (const h of await readdir(join(SYS, "class/hwmon"))) {
      const dir = join(SYS, "class/hwmon", h);
      const name = ((await read(join(dir, "name"))) || h).trim();
      for (const f of (await readdir(dir)).filter((n) => /^temp\d+_input$/.test(n))) {
        const t = await read(join(dir, f));
        if (t) consider(Number(t) / 1000, name);
      }
    }
  } catch {}
  return best as { c: number; sensor: string } | null;
}

// ---------- Memory ----------
async function memory() {
  const m = await read(join(PROC, "meminfo"));
  if (!m) return null;
  const kb = (k: string) => { const v = m.match(new RegExp("^" + k + ":\\s+(\\d+)", "m")); return v ? Number(v[1]) * 1024 : null; };
  const total = kb("MemTotal"), available = kb("MemAvailable"), free = kb("MemFree");
  const cached = [kb("Cached"), kb("Buffers"), kb("SReclaimable")].every((v) => v === null) ? null
    : (kb("Cached") || 0) + (kb("Buffers") || 0) + (kb("SReclaimable") || 0);
  const swapTotal = kb("SwapTotal"), swapFree = kb("SwapFree");
  const psi = await read(join(PROC, "pressure/memory"));
  const pressure = (kind: string) => { const v = psi?.match(new RegExp("^" + kind + " avg10=([\\d.]+) avg60=([\\d.]+)", "m")); return v ? { avg10: Number(v[1]), avg60: Number(v[2]) } : null; };
  return {
    total_bytes: total, available_bytes: available, free_bytes: free, cached_bytes: cached,
    used_bytes: total !== null && available !== null ? total - available : null,
    swap_total_bytes: swapTotal, swap_used_bytes: swapTotal !== null && swapFree !== null ? swapTotal - swapFree : null,
    pressure_some: pressure("some"), pressure_full: pressure("full"),
  };
}

// ---------- Disks ----------
type DiskStat = { name: string; reads: number; writes: number; rbytes: number; wbytes: number; ms: number };
async function diskStats(): Promise<DiskStat[] | null> {
  const s = await read(join(PROC, "diskstats"));
  if (!s) return null;
  const out: DiskStat[] = [];
  for (const line of s.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 14) continue;
    const name = f[2];
    // Whole devices only (partitions would double count), no loop/ram/optical devices.
    if (/^(loop|ram|zram|sr|fd|nbd)/.test(name) || !existsSync(join(SYS, "block", name))) continue;
    const n = f.map(Number);
    out.push({ name, reads: n[3], rbytes: n[5] * 512, writes: n[7], wbytes: n[9] * 512, ms: n[6] + n[10] });
  }
  return out;
}
export function parseDisks(spec = process.env.MONITOR_DISKS || "Root filesystem=/") {
  return spec.split(";").map((p) => p.trim()).filter(Boolean).map((p) => {
    const i = p.indexOf("=");
    return i > 0 ? { label: p.slice(0, i).trim(), path: p.slice(i + 1).trim() } : { label: p, path: p };
  });
}
async function filesystems() {
  const seen = new Map<string, any>();
  for (const d of parseDisks()) {
    try {
      const s = await statfs(d.path);
      const total = s.blocks * s.bsize, avail = s.bavail * s.bsize, used = (s.blocks - s.bfree) * s.bsize;
      const id = `${s.type}:${s.blocks}:${s.bfree}`;
      if (seen.has(id)) { seen.get(id).label += " + " + d.label; continue; }
      seen.set(id, { label: d.label, total_bytes: total, used_bytes: used, available_bytes: avail,
        used_pct: used + avail > 0 ? round((100 * used) / (used + avail)) : null });
    } catch {
      seen.set("missing:" + d.label, { label: d.label, total_bytes: null, used_bytes: null, available_bytes: null, used_pct: null });
    }
  }
  return [...seen.values()];
}
// Directory size by walking it (lstat, symlinks not followed). Bounded; reports null if unreadable.
async function dirSize(path: string | undefined, limit = 200000) {
  if (!path) return null;
  let bytes = 0, files = 0, newest = 0, seen = 0;
  const walk = async (p: string): Promise<boolean> => {
    let entries;
    try { entries = await readdir(p, { withFileTypes: true }); } catch { return p !== path; }
    for (const e of entries) {
      if (++seen > limit) return true;
      const full = join(p, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) {
        try { const s = await lstat(full); bytes += s.blocks * 512 || s.size; files++; newest = Math.max(newest, s.mtimeMs); } catch {}
      }
    }
    return true;
  };
  if (!(await walk(path))) return null;
  return { bytes, files, newest: newest ? new Date(newest).toISOString() : null, truncated: seen > limit };
}

// ---------- Network ----------
type NetDev = { rx: number; tx: number; packets: number; errors: number; ifaces: string[] };
async function netDev(): Promise<NetDev | null> {
  const s = await read(NET_DEV);
  if (!s) return null;
  const out: NetDev = { rx: 0, tx: 0, packets: 0, errors: 0, ifaces: [] };
  for (const line of s.split("\n").slice(2)) {
    const [name, rest] = line.split(":");
    if (!rest) continue;
    const iface = name.trim();
    // Physical/VPN traffic only: loopback and container bridges would double count.
    if (/^(lo|veth|docker|br-|virbr|cni|flannel|cali|vxlan)/.test(iface)) continue;
    const v = rest.trim().split(/\s+/).map(Number);
    out.rx += v[0]; out.packets += v[1] + v[9]; out.errors += v[2] + v[3] + v[10] + v[11]; out.tx += v[8];
    out.ifaces.push(iface);
  }
  return out;
}

// ---------- Probes ----------
export type Probe = { name: string; target: string; ok: boolean | null; ms: Num; error?: string; status?: number };
const timed = async (name: string, target: string, fn: () => Promise<number | void>): Promise<Probe> => {
  const t = performance.now();
  try {
    const status = await fn();
    return { name, target, ok: true, ms: round(performance.now() - t), ...(status ? { status } : {}) };
  } catch (e: any) {
    return { name, target, ok: false, ms: null, error: String(e?.message || e).slice(0, 200) };
  }
};
// Minimal RESP client: one command per connection, no dependency on the queue library.
export function redisCommand(url: string, ...args: string[]): Promise<string | number> {
  const u = new URL(url);
  const encode = (a: string[]) => `*${a.length}\r\n` + a.map((x) => `$${Buffer.byteLength(x)}\r\n${x}\r\n`).join("");
  const cmds: string[] = [];
  if (u.password) cmds.push(encode(u.username ? ["AUTH", decodeURIComponent(u.username), decodeURIComponent(u.password)] : ["AUTH", decodeURIComponent(u.password)]));
  cmds.push(encode(args));
  return new Promise((resolve, reject) => {
    const sock = connect({ host: u.hostname, port: Number(u.port || 6379) });
    sock.setTimeout(3000, () => { sock.destroy(); reject(new Error("timeout")); });
    let buf = "";
    sock.on("connect", () => sock.write(cmds.join("")));
    sock.on("data", (d) => {
      buf += d.toString();
      const lines = buf.split("\r\n");
      if (lines.length <= cmds.length) return;
      const last = lines[cmds.length - 1];
      if (lines.slice(0, cmds.length).some((l) => l.startsWith("-"))) reject(new Error(lines.find((l) => l.startsWith("-"))!.slice(1)));
      else resolve(last.startsWith(":") ? Number(last.slice(1)) : last.slice(1));
      sock.end();
    });
    sock.on("error", reject);
  });
}
async function http(url: string, method = "GET") {
  const r = await fetch(url, { method, redirect: "manual", signal: AbortSignal.timeout(5000), headers: { "user-agent": "satkar-monitor" } });
  await r.arrayBuffer().catch(() => {});
  if (r.status >= (method === "HEAD" ? 500 : 400)) throw new Error("HTTP " + r.status);
  return r.status;
}
const internalHealth = (url: string | undefined, name: string, path: string) =>
  url ? timed(name, new URL(url).host, () => http(url.replace(/\/$/, "") + path)) : Promise.resolve<Probe>({ name, target: "", ok: null, ms: null, error: "not configured" });

// ---------- Collection state ----------
export type Settings = {
  interval: number; rawHours: number; rollupDays: number; alertDays: number; email: boolean;
  dnsName: string; httpTargets: string[]; externalInterval: number; researchEnabled: boolean;
};
export async function loadSettings(db: Pool): Promise<Settings> {
  const s = Object.fromEntries((await db.query("SELECT key,value FROM settings WHERE key LIKE 'monitor.%' OR key='research.enabled'")).rows.map((r) => [r.key, r.value]));
  return {
    interval: Math.min(300, Math.max(10, Number(s["monitor.interval_seconds"] ?? 30))),
    rawHours: Number(s["monitor.raw_retention_hours"] ?? 48), rollupDays: Number(s["monitor.rollup_retention_days"] ?? 31),
    alertDays: Number(s["monitor.alert_retention_days"] ?? 90), email: s["monitor.email_alerts"] === true,
    dnsName: String(s["monitor.dns_name"] ?? ""), httpTargets: Array.isArray(s["monitor.http_targets"]) ? s["monitor.http_targets"].map(String).slice(0, 5) : [],
    externalInterval: Number(s["monitor.external_interval_seconds"] ?? 300), researchEnabled: s["research.enabled"] === true,
  };
}
export type State = {
  at: number | null; cpu: CpuTimes[] | null; disk: DiskStat[] | null; net: NetDev | null;
  storage: { at: number; value: any } | null; external: { at: number; value: Probe[] } | null;
  volumes: { at: number; value: any } | null; restarts: Record<string, number> | null; bootTime: string | null;
  pending: Map<string, number>; roll: { bucket: number; data: Record<string, [number, number, number]> } | null;
  pgDownSince: number | null; lastPrune: number;
};
export function newState(): State {
  return { at: null, cpu: null, disk: null, net: null, storage: null, external: null, volumes: null, restarts: null, bootTime: null,
    pending: new Map(), roll: null, pgDownSince: null, lastPrune: 0 };
}
// Restores the previous container restart counts and boot time so restarts across a collector
// restart (including a server reboot) are still detected.
export async function restore(db: Pool, state: State) {
  const r = (await db.query("SELECT detail FROM monitor_samples ORDER BY at DESC LIMIT 1")).rows[0]?.detail;
  if (!r) return;
  state.bootTime = r.server?.boot_time ?? null;
  if (Array.isArray(r.containers)) state.restarts = Object.fromEntries(r.containers.map((c: any) => [c.name, c.restart_count]));
}

async function dockerGet(path: string) {
  const base = process.env.MONITOR_DOCKER_URL;
  if (!base) throw new Error("Docker metrics are not configured (MONITOR_DOCKER_URL)");
  const r = await fetch(base.replace(/\/$/, "") + path, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error("docker-metrics HTTP " + r.status);
  return r.json();
}

// One sample: host, storage, network, probes, containers and application state.
export async function sample(db: Pool, state: State, settings: Settings) {
  const now = Date.now();
  const dt = state.at ? (now - state.at) / 1000 : null;
  const [server, cpu, temp, mem, disks, io, net, loadavg] = await Promise.all([
    serverInfo(), cpuTimes(), temperature(), memory(), filesystems(), diskStats(), netDev(), read(join(PROC, "loadavg")),
  ]);
  const load = loadavg ? loadavg.split(" ").slice(0, 3).map(Number) : [null, null, null];

  // CPU: deltas against the previous sample (null on the first sample).
  const prevCpu = state.cpu;
  const cores = cpu && prevCpu && prevCpu.length === cpu.length ? cpu.slice(1).map((c, i) => round(share(prevCpu[i + 1], c, (t) => t.total - t.idle))) : null;
  const cpuAll = cpu && prevCpu && prevCpu.length === cpu.length ? cpu[0] : null;
  const cpuPct = cpuAll ? round(share(prevCpu![0], cpuAll, (t) => t.total - t.idle)) : null;

  // Disk I/O rates and average latency per completed I/O.
  let diskIo: any = { read_bps: null, write_bps: null, latency_ms: null, devices: io?.map((d) => d.name) ?? null };
  if (io && state.disk && dt) {
    const sum = (a: DiskStat[], f: (d: DiskStat) => number) => a.reduce((s, d) => s + f(d), 0);
    const ops = sum(io, (d) => d.reads + d.writes) - sum(state.disk, (d) => d.reads + d.writes);
    diskIo = {
      read_bps: round((sum(io, (d) => d.rbytes) - sum(state.disk, (d) => d.rbytes)) / dt, 0),
      write_bps: round((sum(io, (d) => d.wbytes) - sum(state.disk, (d) => d.wbytes)) / dt, 0),
      latency_ms: ops > 0 ? round((sum(io, (d) => d.ms) - sum(state.disk, (d) => d.ms)) / ops, 2) : null,
      operations: ops, devices: diskIo.devices,
    };
  }
  let network: any = { rx_bps: null, tx_bps: null, error_pct: null, rx_total_bytes: net?.rx ?? null, tx_total_bytes: net?.tx ?? null, interfaces: net?.ifaces ?? null };
  if (net && state.net && dt) {
    const packets = net.packets - state.net.packets;
    network = { ...network, rx_bps: round((net.rx - state.net.rx) / dt, 0), tx_bps: round((net.tx - state.net.tx) / dt, 0),
      error_pct: packets > 0 ? round((100 * (net.errors - state.net.errors)) / packets, 3) : null };
  }

  // Probes. Internal ones every sample; DNS and approved external endpoints on their own interval.
  const pg = await timed("PostgreSQL", "query", async () => { await db.query("SELECT 1"); });
  const redisUrl = process.env.REDIS_URL;
  const redis = redisUrl ? await timed("Redis", new URL(redisUrl).host, async () => { if ((await redisCommand(redisUrl, "PING")) !== "PONG") throw new Error("unexpected reply"); })
    : { name: "Redis", target: "", ok: null, ms: null, error: "not configured" };
  const [api, web] = await Promise.all([
    internalHealth(process.env.MONITOR_API_URL, "API", "/api/health"),
    internalHealth(process.env.MONITOR_WEB_URL, "Web (Next.js)", "/api/health"),
  ]);
  if (!state.external || now - state.external.at >= settings.externalInterval * 1000) {
    const probes: Probe[] = [];
    if (settings.dnsName) {
      const resolver = new Resolver({ timeout: 3000, tries: 1 });
      probes.push(await timed("DNS", settings.dnsName, async () => { await resolver.resolve4(settings.dnsName).catch(() => resolver.resolve6(settings.dnsName)); }));
    }
    for (const url of settings.httpTargets) probes.push(await timed("External", url, () => http(url, "HEAD")));
    state.external = { at: now, value: probes };
  }
  const external = state.external.value;

  // Storage consumption, refreshed every 10 minutes (directory walks are not free).
  if (!state.storage || now - state.storage.at >= 600000) {
    const [geo, backups] = await Promise.all([dirSize(process.env.MONITOR_GEO_DIR), dirSize(process.env.MONITOR_BACKUP_DIR)]);
    state.storage = { at: now, value: { geo, backups, measured_at: new Date(now).toISOString() } };
  }
  let dbStats: any = null;
  if (pg.ok) {
    try {
      dbStats = (await db.query(`SELECT pg_database_size(current_database())::bigint AS size,
        (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database())::int AS connections`)).rows[0];
    } catch {}
  }

  // Containers (restricted docker-metrics service). Volumes every 15 minutes.
  let containers: any[] | null = null, containerError: string | null = null;
  try { containers = await dockerGet("/containers"); } catch (e: any) { containerError = e.message; }
  if (containers && (!state.volumes || now - state.volumes.at >= 900000)) {
    try { state.volumes = { at: now, value: await dockerGet("/volumes") }; } catch (e: any) { state.volumes = { at: now, value: { error: e.message } }; }
  }

  // Application state that the alerts and charts need.
  let app: any = null;
  if (pg.ok) {
    try {
      app = (await db.query(`SELECT
        (SELECT count(*)::int FROM research_jobs WHERE state='failed' AND finished_at>now()-interval '1 hour') AS research_failed_1h,
        (SELECT count(*)::int FROM research_jobs WHERE state='running') AS research_running,
        (SELECT count(*)::int FROM research_jobs WHERE state='queued') AS research_queued,
        (SELECT extract(epoch FROM now()-min(created_at))::int FROM research_jobs WHERE state='queued' AND run_after<=now()) AS research_queue_wait_s,
        (SELECT extract(epoch FROM now()-heartbeat_at)::int FROM worker_status WHERE name='maps') AS worker_age_s`)).rows[0];
    } catch {}
  }
  let queue: any = null;
  if (redisUrl && redis.ok) {
    try {
      queue = { waiting: Number(await redisCommand(redisUrl, "LLEN", "bull:discovery:wait")), failed: Number(await redisCommand(redisUrl, "ZCARD", "bull:discovery:failed")) };
    } catch {}
  }

  const total = mem?.total_bytes ?? null;
  const pct = (a: Num | undefined, b: Num) => (a === null || a === undefined || !b ? null : round((100 * a) / b));
  const probesAll = [pg, redis, api, web, ...external];
  const configured = probesAll.filter((p) => p.ok !== null);
  const metrics: Record<string, Num> = {
    cpu_pct: cpuPct, cpu_iowait_pct: cpuAll ? round(share(prevCpu![0], cpuAll, (t) => t.iowait)) : null,
    cpu_steal_pct: cpuAll ? round(share(prevCpu![0], cpuAll, (t) => t.steal)) : null,
    load1: load[0], load5: load[1], load15: load[2], temp_c: temp ? round(temp.c) : null,
    mem_used_pct: pct(mem?.used_bytes, total), mem_available_pct: pct(mem?.available_bytes, total),
    mem_used_bytes: mem?.used_bytes ?? null, mem_available_bytes: mem?.available_bytes ?? null, mem_cached_bytes: mem?.cached_bytes ?? null,
    swap_used_pct: mem?.swap_total_bytes ? pct(mem.swap_used_bytes, mem.swap_total_bytes) : null,
    mem_psi_some: mem?.pressure_some?.avg10 ?? null,
    disk_used_pct: disks.some((d) => d.used_pct !== null) ? Math.max(...disks.filter((d) => d.used_pct !== null).map((d) => d.used_pct)) : null,
    disk_read_bps: diskIo.read_bps, disk_write_bps: diskIo.write_bps, disk_latency_ms: diskIo.latency_ms,
    net_rx_bps: network.rx_bps, net_tx_bps: network.tx_bps, net_err_pct: network.error_pct,
    api_ms: api.ms, web_ms: web.ms, pg_ms: pg.ms, redis_ms: redis.ms,
    dns_ms: external.find((p) => p.name === "DNS")?.ms ?? null,
    ext_ms: external.some((p) => p.name === "External" && p.ms !== null) ? Math.max(...external.filter((p) => p.name === "External" && p.ms !== null).map((p) => p.ms!)) : null,
    probe_fail_pct: configured.length ? round((100 * configured.filter((p) => !p.ok).length) / configured.length) : null,
    db_bytes: dbStats ? Number(dbStats.size) : null,
    containers_running: containers ? containers.filter((c) => c.state === "running").length : null,
    containers_unhealthy: containers ? containers.filter((c) => c.state !== "running" || c.health === "unhealthy").length : null,
    queue_waiting: queue?.waiting ?? null, research_failed_1h: app?.research_failed_1h ?? null, research_queue_wait_s: app?.research_queue_wait_s ?? null,
  };
  const detail = {
    scope: HOST_SCOPE ? "host" : "container", server,
    cpu: { cores, load: { "1m": load[0], "5m": load[1], "15m": load[2] }, temperature: temp ? { c: round(temp.c), sensor: temp.sensor } : null },
    memory: mem, filesystems: disks, disk_io: diskIo, network,
    storage: { ...state.storage.value, database_bytes: dbStats ? Number(dbStats.size) : null, database_connections: dbStats?.connections ?? null, volumes: state.volumes?.value ?? null },
    probes: probesAll, containers, container_error: containerError, app, queue,
  };
  state.at = now; state.cpu = cpu; state.disk = io; state.net = net;
  return { at: new Date(now), metrics, detail };
}

// ---------- Storage, rollups, retention ----------
export async function store(db: Pool, state: State, s: { at: Date; metrics: Record<string, Num>; detail: any }) {
  const bucket = Math.floor(s.at.getTime() / 300000) * 300000;
  if (!state.roll || state.roll.bucket !== bucket) {
    const existing = (await db.query("SELECT data FROM monitor_rollups WHERE bucket=$1", [new Date(bucket)])).rows[0]?.data;
    state.roll = { bucket, data: existing || {} };
  }
  for (const [k, v] of Object.entries(s.metrics)) {
    if (v === null || !Number.isFinite(v)) continue; // unavailable values are not averaged in as zero
    const [avg, max, n] = state.roll.data[k] || [0, -Infinity, 0];
    state.roll.data[k] = [(avg * n + v) / (n + 1), Math.max(max, v), n + 1];
  }
  await db.query("INSERT INTO monitor_samples(at,metrics,detail) VALUES ($1,$2,$3) ON CONFLICT (at) DO NOTHING", [s.at, s.metrics, s.detail]);
  await db.query("INSERT INTO monitor_rollups(bucket,data) VALUES ($1,$2) ON CONFLICT (bucket) DO UPDATE SET data=excluded.data", [new Date(bucket), state.roll.data]);
}
export async function prune(db: Pool, settings: Settings) {
  const r = await db.query(`WITH a AS (DELETE FROM monitor_samples WHERE at < now() - make_interval(hours => $1) RETURNING 1),
    b AS (DELETE FROM monitor_rollups WHERE bucket < now() - make_interval(days => $2) RETURNING 1),
    c AS (DELETE FROM monitor_alerts WHERE resolved_at < now() - make_interval(days => $3) RETURNING 1)
    SELECT (SELECT count(*) FROM a)::int AS samples,(SELECT count(*) FROM b)::int AS rollups,(SELECT count(*) FROM c)::int AS alerts`,
  [settings.rawHours, settings.rollupDays, settings.alertDays]);
  return r.rows[0];
}

// ---------- Alerts ----------
type Check = { rule: string; subject: string; breach: boolean | null; value: Num; message: string };
type Event = { rule: string; subject: string; value: Num; message: string };
export async function evaluate(db: Pool, state: State, settings: Settings, s: { metrics: Record<string, Num>; detail: any }) {
  // The database is down: nothing can be written now. The outage is recorded once it is back.
  const pg = s.detail.probes.find((p: Probe) => p.name === "PostgreSQL");
  if (pg && !pg.ok) { state.pgDownSince ??= Date.now(); return { fired: 0, resolved: 0, events: 0 }; }
  const rules = Object.fromEntries((await db.query("SELECT * FROM monitor_alert_rules")).rows.map((r) => [r.key, r]));
  const m = s.metrics, d = s.detail;
  const thr = (k: string) => (rules[k]?.threshold === null || rules[k]?.threshold === undefined ? null : Number(rules[k].threshold));
  const checks: Check[] = [];
  const events: Event[] = [];
  const over = (v: Num, t: Num) => (v === null || t === null ? null : v > t);
  checks.push({ rule: "cpu_high", subject: "host", breach: over(m.cpu_pct, thr("cpu_high")), value: m.cpu_pct, message: `CPU at ${m.cpu_pct}%` });
  checks.push({ rule: "memory_low", subject: "host", breach: m.mem_available_pct === null || thr("memory_low") === null ? null : m.mem_available_pct < thr("memory_low")!,
    value: m.mem_available_pct, message: `Only ${m.mem_available_pct}% of RAM available` });
  for (const f of d.filesystems) checks.push({ rule: "disk_high", subject: f.label, breach: over(f.used_pct, thr("disk_high")), value: f.used_pct, message: `${f.label} is ${f.used_pct}% full` });
  const api = d.probes.find((p: Probe) => p.name === "API");
  if (api && api.ok !== null) checks.push({ rule: "api_latency", subject: "api", breach: !api.ok || (thr("api_latency") !== null && api.ms > thr("api_latency")!),
    value: api.ms, message: api.ok ? `API health check took ${api.ms} ms` : `API health check failed: ${api.error}` });
  if (d.containers) {
    for (const c of d.containers) checks.push({ rule: "container_unhealthy", subject: c.name, breach: c.state !== "running" || c.health === "unhealthy", value: null,
      message: `${c.name} is ${c.state}${c.health && c.health !== "none" ? " (" + c.health + ")" : ""}` });
    // Containers that no longer exist: their open alerts resolve.
    const names = new Set(d.containers.map((c: any) => c.name));
    for (const r of (await db.query("SELECT subject FROM monitor_alerts WHERE rule='container_unhealthy' AND resolved_at IS NULL")).rows)
      if (!names.has(r.subject)) checks.push({ rule: "container_unhealthy", subject: r.subject, breach: false, value: null, message: "" });
    if (state.restarts) for (const c of d.containers) {
      const before = state.restarts[c.name];
      if (before !== undefined && c.restart_count > before) events.push({ rule: "unexpected_restart", subject: c.name, value: c.restart_count,
        message: `${c.name} restarted on its own (restart count ${before} → ${c.restart_count})` });
    }
    state.restarts = Object.fromEntries(d.containers.map((c: any) => [c.name, c.restart_count]));
  }
  const boot = d.server.boot_time;
  if (boot && state.bootTime && Math.abs(Date.parse(boot) - Date.parse(state.bootTime)) > 120000)
    events.push({ rule: "unexpected_restart", subject: "server", value: null, message: `Server restarted (booted ${boot})` });
  if (boot) state.bootTime = boot;
  if (state.pgDownSince) {
    const secs = Math.round((Date.now() - state.pgDownSince) / 1000);
    if (secs >= (rules.database_down?.duration_seconds ?? 0))
      events.push({ rule: "database_down", subject: "postgres", value: secs, message: `PostgreSQL was unreachable for about ${secs} s` });
    state.pgDownSince = null;
  }
  if (d.app) {
    const age = d.app.worker_age_s;
    checks.push({ rule: "worker_failure", subject: "heartbeat", breach: settings.researchEnabled ? age === null || age > 300 : false, value: age,
      message: age === null ? "Research is enabled but the worker has never reported" : `Research worker heartbeat is ${age} s old` });
    checks.push({ rule: "worker_failure", subject: "failed-jobs", breach: d.app.research_failed_1h > (thr("worker_failure") ?? 0), value: d.app.research_failed_1h,
      message: `${d.app.research_failed_1h} research job(s) failed in the last hour` });
  }

  const open = new Map((await db.query("SELECT id,rule,subject FROM monitor_alerts WHERE resolved_at IS NULL")).rows.map((r) => [r.rule + "|" + r.subject, r.id]));
  const email = settings.email ? "not-implemented" : "disabled";
  let fired = 0, resolved = 0;
  const notify = (level: string, title: string, body: string) =>
    db.query("INSERT INTO notifications(level,title,body,link,audience) VALUES ($1,$2,$3,'#/system','admin')", [level, title.slice(0, 200), body.slice(0, 2000)]);
  const resolve = async (key: string, quiet = false) => {
    const id = open.get(key);
    if (!id) return;
    const r = (await db.query("UPDATE monitor_alerts SET resolved_at=now() WHERE id=$1 AND resolved_at IS NULL RETURNING rule,message", [id])).rows[0];
    open.delete(key);
    if (r) { resolved++; if (!quiet) await notify("success", "Resolved: " + (rules[r.rule]?.label || r.rule), r.message); }
  };
  for (const c of checks) {
    const key = c.rule + "|" + c.subject, rule = rules[c.rule];
    if (!rule || !rule.enabled) { state.pending.delete(key); await resolve(key, true); continue; }
    if (c.breach === null) continue; // not measurable this time: keep the current state
    if (!c.breach) { state.pending.delete(key); await resolve(key); continue; }
    const since = state.pending.get(key) ?? Date.now();
    state.pending.set(key, since);
    if (open.has(key) || Date.now() - since < rule.duration_seconds * 1000) continue;
    const r = await db.query(`INSERT INTO monitor_alerts(rule,subject,severity,message,value,threshold,email,started_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (rule,subject) WHERE resolved_at IS NULL DO NOTHING RETURNING id`,
    [c.rule, c.subject, rule.severity, c.message, c.value, rule.threshold, email, new Date(since)]);
    if (r.rowCount) { fired++; open.set(key, r.rows[0].id); await notify(rule.severity === "critical" ? "error" : "warning", rule.label, c.message); }
  }
  for (const e of events) {
    const rule = rules[e.rule];
    if (!rule || !rule.enabled) continue;
    await db.query(`INSERT INTO monitor_alerts(rule,subject,severity,message,value,email,resolved_at) VALUES ($1,$2,$3,$4,$5,$6,now())`,
      [e.rule, e.subject, rule.severity, e.message, e.value, email]);
    fired++;
    await notify(rule.severity === "critical" ? "error" : "warning", rule.label, e.message);
  }
  return { fired, resolved, events: events.length };
}

// One full collection cycle: sample, store, alert, prune (every 10 minutes), heartbeat.
export async function tick(db: Pool, state: State, settings: Settings) {
  const t = performance.now();
  const s = await sample(db, state, settings);
  const pgOk = s.detail.probes.find((p: Probe) => p.name === "PostgreSQL")?.ok;
  if (!pgOk) { await evaluate(db, state, settings, s); return { stored: false, ms: performance.now() - t }; }
  await store(db, state, s);
  const alerts = await evaluate(db, state, settings, s);
  let pruned = null;
  if (Date.now() - state.lastPrune > 600000) { pruned = await prune(db, settings); state.lastPrune = Date.now(); }
  const ms = Math.round(performance.now() - t);
  await db.query(`INSERT INTO worker_status(name,heartbeat_at,detail) VALUES ('monitor',now(),$1)
    ON CONFLICT (name) DO UPDATE SET heartbeat_at=now(),detail=excluded.detail`,
  [{ interval_seconds: settings.interval, last_cycle_ms: ms, rss_bytes: process.memoryUsage.rss(), scope: s.detail.scope }]);
  return { stored: true, ms, alerts, pruned, sample: s };
}
