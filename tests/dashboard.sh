#!/usr/bin/env bash
# Dashboard end-to-end check in disposable services (PostgreSQL, Redis, API, web, map worker).
# Uses only the SYNTHETIC fixture district (tests/fixtures/make_pbf.py); no network, no real extract.
# usage: npm run build && GEO_PYTHON=/path/venv/bin/python PLAYWRIGHT_DIR=/path/with/node_modules bash tests/dashboard.sh
set -euo pipefail
export PATH="$(pg_config --bindir):$PATH"
tmp=$(mktemp -d)
cleanup(){
 if [[ -n "${E2E_LOGS:-}" ]]; then mkdir -p "$E2E_LOGS"; cp "$tmp"/*.log "$E2E_LOGS"/ 2>/dev/null || true; fi
 for pid in ${collector_pid:-} ${web_pid:-} ${api_pid:-} ${redis_pid:-}; do kill "$pid" 2>/dev/null || true; done
 if [[ -f "$tmp/db/postmaster.pid" ]]; then pg_ctl -D "$tmp/db" -m fast stop >/dev/null; fi
 node -e 'require("fs").rmSync(process.argv[1],{recursive:true})' "$tmp"
}
trap cleanup EXIT
openssl rand -hex 24 > "$tmp/password"
initdb -D "$tmp/db" -U test --pwfile="$tmp/password" -A scram-sha-256 >/dev/null
pg_ctl -D "$tmp/db" -o "-p 55440 -k $tmp -h 127.0.0.1" -l "$tmp/postgres.log" start >/dev/null
redis-server --bind 127.0.0.1 --port 56390 --dir "$tmp" --save '' > "$tmp/redis.log" &
redis_pid=$!
export DISCOVERY_DIR="$tmp" OSM_LIVE=false OSM_OVERPASS_URL= DISCOVERY_SEARCH_URL= DISCOVERY_SEARCH_TOKEN=
export DATABASE_URL="postgresql://test:$(cat "$tmp/password")@127.0.0.1:55440/postgres" REDIS_URL=redis://127.0.0.1:56390
export API_PORT=${API_PORT:-3001} PUBLIC_SOURCE_HOSTS=www.openstreetmap.org
export APP_SECRET=$(openssl rand -hex 32) ADMIN_PASSWORD=$(openssl rand -hex 16) VIEWER_PASSWORD=$(openssl rand -hex 16)
export GEO_PYTHON="${GEO_PYTHON:-python3}" GEO_CACHE="$tmp/geo-cache" GEO_WORK="$tmp/geo-work"
export GEO_SOURCE_URL="synthetic-fixture://tests/fixtures/make_pbf.py"
mkdir -p "$GEO_CACHE" "$GEO_WORK"
"$GEO_PYTHON" tests/fixtures/make_pbf.py "$GEO_CACHE" >/dev/null
sleep 1
node dist/migrate.js
printf '%s' "$ADMIN_PASSWORD" | node dist/user.js admin@example.org admin
printf '%s' "$VIEWER_PASSWORD" | node dist/user.js viewer@example.org viewer
node dist/main.js > "$tmp/api.log" 2>&1 &
api_pid=$!
# The built web server proxies /api to 127.0.0.1:3001 (rewrites are fixed at build time).
node_modules/.bin/next start web -H 127.0.0.1 -p 33124 > "$tmp/web.log" 2>&1 &
web_pid=$!
curl -fsS --retry 30 --retry-all-errors --retry-delay 1 http://127.0.0.1:33124/api/health >/dev/null
# Monitoring collector on this host (real /proc metrics), every 10 s; no Docker in this harness.
psql "$DATABASE_URL" -qXc "UPDATE settings SET value='10' WHERE key='monitor.interval_seconds'"
mkdir -p "$tmp/backups"
MONITOR_DISKS="Root filesystem=/" MONITOR_GEO_DIR="$GEO_CACHE" MONITOR_BACKUP_DIR="$tmp/backups" \
 MONITOR_API_URL=http://127.0.0.1:$API_PORT MONITOR_WEB_URL=http://127.0.0.1:33124 node dist/collector.js > "$tmp/collector.log" 2>&1 &
collector_pid=$!
NODE_PATH="${PLAYWRIGHT_DIR:-.}/node_modules" node tests/dashboard.js
