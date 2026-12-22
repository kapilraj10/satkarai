// Monitoring under Docker Compose (run by tests/browser.sh): the collector inside its container must
// report this host's real values, and the containers of this Compose project only.
// usage: node tests/monitoring-docker.js <origin> <email> <password> <mode: metrics|alert-open|alert-resolved|restart> [subject]
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");

const [origin, email, password, mode, subject] = process.argv.slice(2);
(async () => {
  const login = await (await fetch(origin + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) })).json();
  const get = async (p) => {
    const r = await fetch(origin + "/api/" + p, { headers: { Authorization: "Bearer " + login.token } });
    assert.equal(r.status, 200, p);
    return r.json();
  };
  const started = Date.now(), deadline = started + 120000;
  const until = async (fn, what) => {
    for (;;) {
      const v = await fn().catch(() => null);
      if (v) return v;
      if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
      await new Promise((r) => setTimeout(r, 3000));
    }
  };
  if (mode === "metrics") {
    const o = await until(async () => {
      const x = await get("monitoring/overview");
      // A sample taken after this check started (a restore stops containers) with everything running again.
      const fresh = x.latest && Date.parse(x.latest.at) > started && x.latest.detail.containers?.every((c) => c.state === "running" && c.cpu_pct != null);
      return fresh && x.latest.metrics.cpu_pct != null && x.latest.metrics.net_rx_bps != null ? x : null;
    }, "two samples with rates");
    const m = o.latest.metrics, d = o.latest.detail;
    assert.equal(d.scope, "host");
    assert.equal(d.server.hostname, os.hostname(), "host name, not the container id");
    assert.equal(d.server.kernel, os.release());
    assert.equal(d.server.cores_logical, os.cpus().length);
    assert.equal(d.memory.total_bytes, os.totalmem(), "host RAM, not the container limit");
    assert.match(d.server.os, new RegExp(fs.readFileSync("/etc/os-release", "utf8").match(/^PRETTY_NAME="?([^"\n]*)/m)[1].replace(/[.()]/g, "\\$&")));
    assert.ok(Math.abs(d.server.uptime_seconds - os.uptime()) < 120);
    const hostIfaces = fs.readFileSync("/proc/net/dev", "utf8").split("\n").slice(2).map((l) => l.split(":")[0].trim())
      .filter((n) => n && !/^(lo|veth|docker|br-|virbr|cni|flannel|cali|vxlan)/.test(n));
    assert.deepEqual(d.network.interfaces, hostIfaces, "host network namespace, not the container's");
    assert.ok(m.net_rx_bps >= 0 && m.disk_used_pct > 0);
    const services = d.containers.map((c) => c.service).sort();
    assert.deepEqual(services, ["api", "db", "docker-metrics", "monitor", "redis", "web", "worker"]);
    for (const c of d.containers) {
      assert.equal(c.state, "running", c.name);
      assert.ok(c.mem_bytes > 0 && c.mem_limit_bytes > 0, c.name + " memory and limit");
      assert.ok(!("env" in c) && !("Env" in c) && !("labels" in c), "sanitized summary");
    }
    assert.ok(d.containers.find((c) => c.service === "api").health === "healthy");
    assert.ok(Array.isArray(d.storage.volumes) && d.storage.volumes.some((v) => v.name === "pgdata" && v.size_bytes > 0));
    assert.ok(d.storage.geo && d.storage.backups, "dataset and backup storage measured");
    for (const p of d.probes.filter((p) => p.name !== "External" && p.name !== "DNS")) assert.equal(p.ok, true, p.name);
    const h = await get("monitoring/history?range=1h");
    assert.ok(h.points.length >= 2);
    const mon = d.containers.find((c) => c.service === "monitor"), dm = d.containers.find((c) => c.service === "docker-metrics");
    console.log(JSON.stringify({ hostname: d.server.hostname, os: d.server.os, cores: d.server.cores_logical, containers: services.length,
      cycle_ms: o.collector.detail.last_cycle_ms, monitor_mem_mib: +(mon.mem_bytes / 2 ** 20).toFixed(1), monitor_cpu_pct: mon.cpu_pct,
      docker_metrics_mem_mib: +(dm.mem_bytes / 2 ** 20).toFixed(1), docker_metrics_cpu_pct: dm.cpu_pct }));
  } else if (mode === "alert-open" || mode === "alert-resolved") {
    await until(async () => {
      const open = (await get("monitoring/alerts?status=open&rule=container_unhealthy")).rows.some((a) => a.subject.includes(subject));
      return mode === "alert-open" ? open : !open;
    }, mode + " for " + subject);
    console.log(mode + " " + subject + " ok");
  } else if (mode === "restart") {
    const a = await until(async () => (await get("monitoring/alerts?rule=unexpected_restart")).rows.find((x) => x.subject.includes(subject)), "restart event for " + subject);
    console.log("restart event: " + a.message);
  }
})().catch((e) => { console.error(e); process.exit(1); });
