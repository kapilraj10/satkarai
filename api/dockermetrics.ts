// Restricted, read-only Docker metrics service. It is the only Satkar AI process with the Docker socket,
// sits on an internal network reachable only by the collector, and answers exactly three GET paths with
// sanitized summaries of this Compose project's containers: no environment, labels, mounts, commands or
// any other container on the host. It issues only GET requests to the Docker API.
import { request, createServer } from "node:http";
import { hostname } from "node:os";

const SOCKET = process.env.DOCKER_SOCKET || "/var/run/docker.sock";
const PORT = Number(process.env.DOCKER_METRICS_PORT || 9101);

function docker(path: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: SOCKET, path, method: "GET", headers: { host: "docker" }, timeout: 8000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; if (body.length > 8_000_000) req.destroy(new Error("response too large")); });
      res.on("end", () => {
        if ((res.statusCode || 500) >= 400) return reject(new Error("Docker API " + res.statusCode));
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("Docker API timeout")));
    req.on("error", reject);
    req.end();
  });
}

let project: string | null = process.env.DOCKER_PROJECT || null;
async function ownProject() {
  if (project) return project;
  // The container's hostname is its short id; its Compose project label scopes everything below.
  const me = await docker(`/containers/${encodeURIComponent(hostname())}/json`);
  project = me?.Config?.Labels?.["com.docker.compose.project"] || null;
  if (!project) throw new Error("not running under Docker Compose and DOCKER_PROJECT is not set");
  return project;
}

const prev = new Map<string, { cpu: number; system: number; rx: number; tx: number; at: number }>();
async function containers() {
  const p = await ownProject();
  const filters = encodeURIComponent(JSON.stringify({ label: ["com.docker.compose.project=" + p] }));
  const list: any[] = await docker(`/containers/json?all=1&filters=${filters}`);
  const out = await Promise.all(list.filter((c) => c.Labels?.["com.docker.compose.oneoff"] !== "True").map(async (c) => {
    const i = await docker(`/containers/${c.Id}/json`);
    const running = !!i.State?.Running;
    const s = running ? await docker(`/containers/${c.Id}/stats?stream=false&one-shot=true`).catch(() => null) : null;
    const now = Date.now();
    let cpuPct: number | null = null, rxBps: number | null = null, txBps: number | null = null;
    let memBytes: number | null = null, rx: number | null = null, tx: number | null = null;
    if (s) {
      const cpu = s.cpu_stats?.cpu_usage?.total_usage, system = s.cpu_stats?.system_cpu_usage, cores = s.cpu_stats?.online_cpus || 1;
      const ms = s.memory_stats || {};
      if (typeof ms.usage === "number") memBytes = ms.usage - (ms.stats?.inactive_file ?? ms.stats?.total_inactive_file ?? 0);
      const nets = Object.values(s.networks || {}) as any[];
      if (nets.length) { rx = nets.reduce((a, n) => a + n.rx_bytes, 0); tx = nets.reduce((a, n) => a + n.tx_bytes, 0); }
      const before = prev.get(c.Id);
      if (before && typeof cpu === "number" && typeof system === "number" && system > before.system)
        cpuPct = Math.round(((cpu - before.cpu) / (system - before.system)) * cores * 1000) / 10;
      if (before && rx !== null && tx !== null && now > before.at) {
        rxBps = Math.round(((rx - before.rx) * 1000) / (now - before.at));
        txBps = Math.round(((tx - before.tx) * 1000) / (now - before.at));
      }
      if (typeof cpu === "number" && typeof system === "number") prev.set(c.Id, { cpu, system, rx: rx ?? 0, tx: tx ?? 0, at: now });
    }
    return {
      name: (c.Names?.[0] || c.Id.slice(0, 12)).replace(/^\//, ""),
      service: c.Labels?.["com.docker.compose.service"] ?? null,
      state: i.State?.Status ?? null,
      health: i.State?.Health?.Status ?? "none",
      restart_count: i.RestartCount ?? null,
      started_at: running ? i.State?.StartedAt : null,
      finished_at: !running && i.State?.FinishedAt?.startsWith("0001") === false ? i.State.FinishedAt : null,
      exit_code: running ? null : i.State?.ExitCode ?? null,
      oom_killed: i.State?.OOMKilled ?? null,
      cpu_pct: cpuPct,
      mem_bytes: memBytes,
      mem_limit_bytes: i.HostConfig?.Memory || null, // 0 means no limit: reported as unavailable, not 0
      cpu_limit: i.HostConfig?.NanoCpus ? i.HostConfig.NanoCpus / 1e9 : null,
      net_rx_bytes: rx, net_tx_bytes: tx, net_rx_bps: rxBps, net_tx_bps: txBps,
      pids: s?.pids_stats?.current ?? null,
    };
  }));
  const ids = new Set(list.map((c) => c.Id));
  for (const id of prev.keys()) if (!ids.has(id)) prev.delete(id);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// Volume sizes need a full disk-usage scan, so they are cached for 15 minutes.
let volumeCache: { at: number; value: any } | null = null;
async function volumes() {
  if (volumeCache && Date.now() - volumeCache.at < 900000) return volumeCache.value;
  const p = await ownProject();
  const df = await docker("/system/df?type=volume");
  const value = (df.Volumes || []).filter((v: any) => v.Labels?.["com.docker.compose.project"] === p).map((v: any) => ({
    name: v.Labels?.["com.docker.compose.volume"] || v.Name,
    size_bytes: v.UsageData?.Size >= 0 ? v.UsageData.Size : null,
    containers: v.UsageData?.RefCount >= 0 ? v.UsageData.RefCount : null,
  }));
  volumeCache = { at: Date.now(), value };
  return value;
}

// Requests are served one at a time so CPU deltas are computed between consecutive samples.
let chain: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>) => { const r = chain.then(fn, fn); chain = r.catch(() => {}); return r; };
const ROUTES: Record<string, () => Promise<unknown>> = {
  "/containers": () => serial(containers),
  "/volumes": () => serial(volumes),
  "/health": async () => ({ ok: true, project: await ownProject() }),
};
createServer(async (req, res) => {
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const route = ROUTES[(req.url || "").split("?")[0]];
  if (req.method !== "GET") return send(405, { error: "read-only" });
  if (!route) return send(404, { error: "not found" });
  try { send(200, await route()); } catch (e: any) { send(502, { error: String(e?.message || e).slice(0, 200) }); }
}).listen(PORT, "0.0.0.0", () => console.log(`docker-metrics: read-only on :${PORT}`));
