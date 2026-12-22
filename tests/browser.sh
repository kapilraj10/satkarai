#!/usr/bin/env bash
set -euo pipefail
dir=$(mktemp -d)
export POSTGRES_PASSWORD=$(openssl rand -hex 24) APP_SECRET=$(openssl rand -hex 32) PUBLIC_SOURCE_HOSTS=directory.example CHECK_PASSWORD=$(openssl rand -hex 24)
export WEB_PORT=33221 SATKAR_IMAGE=satkar:phase2-check SATKAR_GEO_IMAGE=satkar-geo:phase2-check
export COMPOSE_PROJECT_NAME=satkartest$$
export OSM_LIVE=false OSM_OVERPASS_URL='' DISCOVERY_SEARCH_URL='' DISCOVERY_SEARCH_TOKEN=''
mkdir "$dir/providers" "$dir/backups"
export BACKUP_DIR="$dir/backups"
cleanup(){
 [[ $? -ne 0 ]] && docker compose logs --tail 40 monitor docker-metrics web 2>&1 | tail -80
 docker compose down --volumes
 node -e 'require("fs").rmSync(process.argv[1],{recursive:true})' "$dir"
}
trap cleanup EXIT
docker compose build
docker compose up -d --wait
# Faster sampling for the test (the collector reloads settings every cycle).
docker compose exec -T db psql -U satkar -d satkar -qXc "UPDATE settings SET value='10' WHERE key='monitor.interval_seconds'; UPDATE monitor_alert_rules SET duration_seconds=0 WHERE key='container_unhealthy'"
curl -fsS --retry 12 --retry-all-errors --retry-delay 2 http://127.0.0.1:33221/api/health
printf '%s' "$CHECK_PASSWORD" | docker compose exec -T api node dist/user.js check@example.org admin
docker stats --no-stream --format "{{.Name}} {{.MemUsage}}" $(docker compose ps -q)
NODE_PATH="${PLAYWRIGHT_DIR:-.}/node_modules" node tests/browser.js
# Backup and restore round trip against the running stack.
before=$(docker compose exec -T db psql -U satkar -d satkar -XAtc "SELECT count(*) FROM leads")
deploy/backup.sh "$dir/backups"
docker compose exec -T db psql -U satkar -d satkar -XAtc "DELETE FROM campaign_leads; DELETE FROM business_contacts; DELETE FROM lead_sources; UPDATE discovery_results SET lead_id=NULL; DELETE FROM leads"
RESTORE_CONFIRM=yes deploy/restore.sh "$(ls "$dir"/backups/satkar-*.dump)"
after=$(docker compose exec -T db psql -U satkar -d satkar -XAtc "SELECT count(*) FROM leads")
[[ "$before" == "$after" && "$after" -gt 0 ]] || { echo "restore mismatch: $before vs $after"; exit 1; }
curl -fsS --retry 20 --retry-all-errors --retry-delay 2 http://127.0.0.1:33221/api/health
docker compose exec -T db psql -U satkar -d satkar -XAtc "SELECT detail->>'state' FROM worker_status WHERE name='maps'"
# Monitoring under Docker: real host values, project containers only, restricted docker-metrics.
origin=http://127.0.0.1:33221
node tests/monitoring-docker.js $origin check@example.org "$CHECK_PASSWORD" metrics
# Only docker-metrics holds the socket; the API and collector do not.
for s in api web monitor; do docker compose exec -T $s sh -c '! test -e /var/run/docker.sock' || { echo "socket exposed in $s"; exit 1; }; done
# docker-metrics: read-only, three paths, no environment leaks, unreachable from outside its network.
docker compose exec -T monitor node -e '
const u="http://docker-metrics:9101";
(async()=>{
 const post=await fetch(u+"/containers",{method:"POST"}); if(post.status!==405) throw Error("POST "+post.status);
 for (const p of ["/containers/json","/v1.43/containers/json","/images/json","/info","/containers/x/exec"]) { const r=await fetch(u+p); if(r.status!==404) throw Error(p+" "+r.status); }
 const body=await (await fetch(u+"/containers")).text();
 if (/POSTGRES_PASSWORD|APP_SECRET|"Env"|"Mounts"|"Labels"/.test(body) || body.includes(process.env.DATABASE_URL.split(":")[2].split("@")[0])) throw Error("leak");
 console.log("docker-metrics restrictions ok");
})().catch(e=>{console.error(e.message);process.exit(1)})'
docker compose exec -T docker-metrics node -e 'fetch("http://api:3001/api/health",{signal:AbortSignal.timeout(3000)}).then(()=>{console.error("docker-metrics can reach the app network");process.exit(1)},()=>console.log("docker-metrics isolated ok"))'
# Alerts: a stopped container opens an alert and resolves when it is back; a crash restart is recorded.
docker compose stop worker
node tests/monitoring-docker.js $origin check@example.org "$CHECK_PASSWORD" alert-open worker
docker compose start worker
node tests/monitoring-docker.js $origin check@example.org "$CHECK_PASSWORD" alert-resolved worker
# Redis exits on its own (not a docker stop), so the restart policy restarts it: an unexpected restart.
docker compose exec -T redis redis-cli shutdown nosave || true
node tests/monitoring-docker.js $origin check@example.org "$CHECK_PASSWORD" restart redis
curl -fsS --retry 20 --retry-all-errors --retry-delay 2 $origin/api/health >/dev/null
docker stats --no-stream --format "{{.Name}} {{.MemUsage}} {{.CPUPerc}}" $(docker compose ps -q monitor docker-metrics)
docker compose exec -T db psql -U satkar -d satkar -XAtc "SELECT count(*) AS samples, pg_size_pretty(pg_total_relation_size('monitor_samples')) FROM monitor_samples"
echo "Docker stack, backup and restore passed ($after leads)" 
