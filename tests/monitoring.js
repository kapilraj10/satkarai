// Monitoring: real host metrics from this machine, alert thresholds and lifecycle, history ranges,
// retention and admin-only access. Container metrics come from a loopback mock of the docker-metrics
// service (the real one is exercised by tests/browser.sh under Docker). No external network.
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

module.exports = async function monitoring(origin, token, db) {
  const c = require("../dist/collect.js");
  async function call(method, p, body, status = 200, raw = false) {
    const r = await fetch(origin + "/api/" + p, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    });
    const text = await r.text();
    assert.equal(r.status, status, method + " " + p + " " + text.slice(0, 300));
    return raw ? { text, headers: r.headers } : JSON.parse(text);
  }
  const get = (p, s) => call("GET", p, undefined, s);
  const patch = (p, b, s) => call("PATCH", p, b, s);

  // Before any sample: nothing is invented.
  let o = await get("monitoring/overview");
  assert.equal(o.latest, null);
  assert.equal(o.collector.online, false);
  assert.equal(o.rules.length, 8);

  // Loopback stand-in for the docker-metrics service.
  const mock = { containers: [
    { name: "satkar-api-1", service: "api", state: "running", health: "healthy", restart_count: 0, started_at: new Date().toISOString(), cpu_pct: 1.5, mem_bytes: 50e6, mem_limit_bytes: 768 * 2 ** 20, net_rx_bps: 10, net_tx_bps: 20 },
    { name: "satkar-db-1", service: "db", state: "running", health: "healthy", restart_count: 0, started_at: new Date().toISOString(), cpu_pct: 0.5, mem_bytes: 40e6, mem_limit_bytes: 2 ** 31, net_rx_bps: 5, net_tx_bps: 5 },
  ], volumes: [{ name: "pgdata", size_bytes: 123456, containers: 1 }] };
  const server = http.createServer((req, res) => {
    const body = req.url === "/containers" ? mock.containers : req.url === "/volumes" ? mock.volumes : req.url === "/ext" ? "" : null;
    res.writeHead(body === null ? 404 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "satkar-monitor-"));
  fs.mkdirSync(tmp + "/geo"); fs.mkdirSync(tmp + "/backups");
  fs.writeFileSync(tmp + "/geo/extract.osm.pbf", Buffer.alloc(300000, 1));
  fs.writeFileSync(tmp + "/backups/satkar-x.dump", Buffer.alloc(5000, 1));
  Object.assign(process.env, {
    MONITOR_DISKS: "Root filesystem=/", MONITOR_GEO_DIR: tmp + "/geo", MONITOR_BACKUP_DIR: tmp + "/backups",
    MONITOR_API_URL: "http://127.0.0.1:" + (process.env.API_PORT || 3001), MONITOR_WEB_URL: origin, MONITOR_DOCKER_URL: base,
  });
  const state = c.newState();
  const settings = async (extra = {}) => ({ ...(await c.loadSettings(db)), ...extra });

  try {
    // Two cycles: rates and CPU need a previous sample.
    let r = await c.tick(db, state, await settings({ httpTargets: [base + "/ext"] }));
    assert.equal(r.stored, true);
    assert.equal(r.sample.metrics.cpu_pct, null, "first sample has no CPU delta: unavailable, not 0");
    await new Promise((res) => setTimeout(res, 1100));
    r = await c.tick(db, state, await settings({ httpTargets: [base + "/ext"] }));
    const m = r.sample.metrics, d = r.sample.detail;
    // Real host values checked against independent sources.
    assert.equal(d.scope, "host");
    assert.equal(d.server.hostname, os.hostname());
    assert.equal(d.server.kernel, os.release());
    assert.equal(d.server.cores_logical, os.cpus().length);
    assert.equal(d.cpu.cores.length, os.cpus().length);
    assert.ok(m.cpu_pct >= 0 && m.cpu_pct <= 100, "cpu " + m.cpu_pct);
    assert.ok(Math.abs(d.server.uptime_seconds - os.uptime()) < 5);
    const memTotal = Number(fs.readFileSync("/proc/meminfo", "utf8").match(/MemTotal:\s+(\d+)/)[1]) * 1024;
    assert.equal(d.memory.total_bytes, memTotal);
    assert.equal(d.memory.total_bytes, os.totalmem());
    assert.ok(m.mem_used_pct > 0 && m.mem_used_pct < 100);
    const sfs = fs.statfsSync("/");
    assert.equal(d.filesystems[0].total_bytes, sfs.blocks * sfs.bsize);
    assert.ok(m.disk_used_pct > 0 && m.disk_used_pct < 100);
    assert.ok(Math.abs(m.load1 - os.loadavg()[0]) < 5, "load average from /proc/loadavg");
    for (const k of ["disk_read_bps", "disk_write_bps", "net_rx_bps", "net_tx_bps"]) assert.ok(m[k] === null || m[k] >= 0, k);
    assert.ok(m.temp_c === null || (m.temp_c > 0 && m.temp_c < 130));
    for (const k of ["pg_ms", "redis_ms", "api_ms", "web_ms", "ext_ms"]) assert.ok(m[k] > 0, k + " measured");
    assert.equal(m.dns_ms, null, "DNS check is off until a name is approved");
    assert.equal(m.probe_fail_pct, 0);
    assert.ok(m.db_bytes > 1e6);
    assert.equal(d.storage.geo.files, 1);
    assert.ok(d.storage.geo.bytes >= 300000);
    assert.equal(d.storage.backups.files, 1);
    assert.equal(m.containers_running, 2);
    assert.deepEqual(d.storage.volumes, mock.volumes);
    assert.ok(r.ms < 3000, "cycle took " + r.ms + " ms");

    // Overview and history through the API.
    o = await get("monitoring/overview");
    assert.equal(o.collector.online, true);
    assert.equal(o.latest.detail.server.hostname, os.hostname());
    assert.ok(o.app.api_requests.count > 0);
    assert.equal(o.app.database.ok, true);
    assert.equal(o.app.schedulers.research_on, false);
    const h1 = await get("monitoring/history?range=1h");
    assert.ok(h1.points.length >= 2);
    assert.ok(h1.points.some((p) => p.v.cpu_pct), "CPU series present");
    for (const range of ["24h", "7d", "30d"]) {
      const h = await get("monitoring/history?range=" + range);
      assert.ok(h.points.length >= 1 && h.bucket_seconds > 0, range);
      const p = h.points.at(-1).v.mem_used_pct;
      assert.ok(p[0] > 0 && p[1] >= p[0], "average and peak for " + range);
    }
    const only = await get("monitoring/history?range=1h&keys=cpu_pct,bad-key!");
    assert.ok(only.points.every((p) => Object.keys(p.v).every((k) => k === "cpu_pct")));
    await get("monitoring/history?range=2y", 400);

    // Rule validation: thresholds stay inside their unit's range.
    await patch("monitoring/rules/memory_low", { threshold: 0 }, 400);
    await patch("monitoring/rules/memory_low", { threshold: 101 }, 400);
    await patch("monitoring/rules/container_unhealthy", { threshold: 5 }, 400);
    await patch("monitoring/rules/nope", { enabled: true }, 400);
    await patch("monitoring/rules/memory_low", { duration_seconds: -1 }, 400);

    // The disk rule is exercised on its own below (a nearly full CI disk must not interfere here).
    await patch("monitoring/rules/disk_high", { enabled: false });
    // Duration: a breach must last for the rule's duration before it fires.
    await patch("monitoring/rules/memory_low", { threshold: 100, duration_seconds: 3600 });
    await c.tick(db, state, await settings());
    let open = (await get("monitoring/alerts?status=open&rule=memory_low")).rows;
    assert.equal(open.length, 0, "pending, not yet fired");
    await patch("monitoring/rules/memory_low", { duration_seconds: 0 });
    await c.tick(db, state, await settings());
    open = (await get("monitoring/alerts?status=open&rule=memory_low")).rows;
    assert.equal(open.length, 1);
    assert.equal(open[0].email, "disabled", "email alerts are off by default");
    const note = (await db.query("SELECT * FROM notifications WHERE title='Low available RAM' ORDER BY id DESC LIMIT 1")).rows[0];
    assert.equal(note.audience, "admin");
    assert.equal(note.link, "#/system");
    assert.equal(note.level, "error");
    // A second cycle does not duplicate the open alert.
    await c.tick(db, state, await settings());
    assert.equal((await get("monitoring/alerts?status=open&rule=memory_low")).total, 1);
    // Back to normal: resolved, with a notification.
    await patch("monitoring/rules/memory_low", { threshold: 10, duration_seconds: 120 });
    await c.tick(db, state, await settings());
    assert.equal((await get("monitoring/alerts?status=open&rule=memory_low")).total, 0);
    assert.ok((await db.query("SELECT 1 FROM notifications WHERE title='Resolved: Low available RAM'")).rowCount);

    // Disk threshold, with email alerts switched on: recorded as not-implemented (nothing is sent).
    await patch("settings", { key: "monitor.email_alerts", value: true });
    await patch("monitoring/rules/disk_high", { enabled: true, threshold: 1 });
    await c.tick(db, state, await settings());
    const disk = (await get("monitoring/alerts?status=open&rule=disk_high")).rows[0];
    assert.equal(disk.email, "not-implemented");
    assert.equal(disk.subject, "Root filesystem");
    // Disabling a rule resolves its open alerts.
    await patch("monitoring/rules/disk_high", { enabled: false });
    await c.tick(db, state, await settings());
    assert.equal((await get("monitoring/alerts?status=open&rule=disk_high")).total, 0);
    await patch("monitoring/rules/disk_high", { enabled: true, threshold: 85 });
    await patch("settings", { key: "monitor.email_alerts", value: false });

    // Containers: unhealthy and unexpected restart (restart count increased).
    await patch("monitoring/rules/container_unhealthy", { duration_seconds: 0 });
    mock.containers[1] = { ...mock.containers[1], health: "unhealthy", restart_count: 2 };
    await c.tick(db, state, await settings());
    open = (await get("monitoring/alerts?status=open&rule=container_unhealthy")).rows;
    assert.equal(open.length, 1);
    assert.equal(open[0].subject, "satkar-db-1");
    const restart = (await get("monitoring/alerts?rule=unexpected_restart")).rows;
    assert.equal(restart.length, 1);
    assert.match(restart[0].message, /0 → 2/);
    assert.ok(restart[0].resolved_at, "restart is recorded as an event");
    mock.containers[1] = { ...mock.containers[1], health: "healthy" };
    await c.tick(db, state, await settings());
    assert.equal((await get("monitoring/alerts?status=open&rule=container_unhealthy")).total, 0);

    // Worker failure: research switched on but no worker heartbeat.
    await db.query("UPDATE settings SET value='true' WHERE key='research.enabled'");
    await c.tick(db, state, await settings());
    assert.equal((await get("monitoring/alerts?status=open&rule=worker_failure")).rows[0]?.subject, "heartbeat");
    await db.query("UPDATE settings SET value='false' WHERE key='research.enabled'");
    await c.tick(db, state, await settings());
    assert.equal((await get("monitoring/alerts?status=open&rule=worker_failure")).total, 0);

    // API latency threshold and a failing API check.
    await patch("monitoring/rules/api_latency", { threshold: 10, duration_seconds: 0 });
    process.env.MONITOR_API_URL = "http://127.0.0.1:1";
    await c.tick(db, state, await settings());
    const apiAlert = (await get("monitoring/alerts?status=open&rule=api_latency")).rows[0];
    assert.match(apiAlert.message, /failed/);
    process.env.MONITOR_API_URL = "http://127.0.0.1:" + (process.env.API_PORT || 3001);
    await patch("monitoring/rules/api_latency", { threshold: 1500, duration_seconds: 120 });
    await c.tick(db, state, await settings());
    assert.equal((await get("monitoring/alerts?status=open&rule=api_latency")).total, 0);

    // Database outage (simulated probe failure) and server reboot are recorded as events.
    await patch("monitoring/rules/database_down", { duration_seconds: 0 });
    const down = await c.sample(db, state, await settings());
    down.detail.probes.find((p) => p.name === "PostgreSQL").ok = false;
    await c.evaluate(db, state, await settings(), down);
    assert.ok(state.pgDownSince);
    state.bootTime = "2000-01-01T00:00:00.000Z";
    await c.tick(db, state, await settings());
    const events = (await get("monitoring/alerts?status=resolved")).rows.map((a) => a.rule + ":" + a.subject);
    assert.ok(events.includes("database_down:postgres"));
    assert.ok(events.includes("unexpected_restart:server"));

    // Unavailable is never zero: without docker-metrics the container fields are null.
    delete process.env.MONITOR_DOCKER_URL;
    r = await c.tick(db, state, await settings());
    assert.equal(r.sample.metrics.containers_running, null);
    assert.equal(r.sample.detail.containers, null);
    assert.match(r.sample.detail.container_error, /not configured/);

    // Alert history: pagination and CSV export.
    const all = await get("monitoring/alerts?size=2");
    assert.ok(all.total >= 6 && all.rows.length === 2);
    const csv = await call("GET", "monitoring/alerts?format=csv", undefined, 200, true);
    assert.match(csv.headers.get("content-type"), /text\/csv/);
    assert.equal(csv.text.split("\r\n")[0], "id,rule,subject,severity,message,value,threshold,started_at,resolved_at,email");

    // Settings validation for approved external checks.
    await patch("settings", { key: "monitor.http_targets", value: ["http://example.org/"] }, 400);
    await patch("settings", { key: "monitor.http_targets", value: ["https://user:pw@example.org/"] }, 400);
    await patch("settings", { key: "monitor.http_targets", value: Array(6).fill("https://example.org/") }, 400);
    await patch("settings", { key: "monitor.dns_name", value: "10.0.0.1" }, 400);
    await patch("settings", { key: "monitor.dns_name", value: "https://example.org" }, 400);
    await patch("settings", { key: "monitor.interval_seconds", value: 5 }, 400);
    await patch("settings", { key: "monitor.interval_seconds", value: 15 });
    assert.equal((await settings()).interval, 15);
    await patch("settings", { key: "monitor.interval_seconds", value: 30 });

    // Retention is bounded: old samples, rollups and resolved alerts are deleted, recent ones kept.
    await db.query("INSERT INTO monitor_samples(at,metrics) VALUES (now()-interval '100 hours','{}')");
    await db.query("INSERT INTO monitor_rollups(bucket,data) VALUES (now()-interval '40 days','{}')");
    await db.query("INSERT INTO monitor_alerts(rule,severity,message,started_at,resolved_at) VALUES ('cpu_high','warning','old',now()-interval '200 days',now()-interval '200 days')");
    const before = (await db.query("SELECT count(*)::int AS n FROM monitor_samples WHERE at > now()-interval '1 hour'")).rows[0].n;
    const pruned = await c.prune(db, await settings());
    assert.deepEqual(pruned, { samples: 1, rollups: 1, alerts: 1 });
    assert.equal((await db.query("SELECT count(*)::int AS n FROM monitor_samples")).rows[0].n, before);
    assert.ok((await db.query("SELECT count(*)::int AS n FROM audit WHERE action LIKE 'monitoring.rule.%'")).rows[0].n >= 10, "rule changes are audited");
    const hb = (await db.query("SELECT detail FROM worker_status WHERE name='monitor'")).rows[0].detail;
    console.log(`Monitoring: real host metrics, probes, containers (mock), thresholds, alert lifecycle, history, retention passed (cycle ${hb.last_cycle_ms} ms)`);
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const k of ["MONITOR_DISKS", "MONITOR_GEO_DIR", "MONITOR_BACKUP_DIR", "MONITOR_API_URL", "MONITOR_WEB_URL", "MONITOR_DOCKER_URL"]) delete process.env[k];
  }
};
