#!/usr/bin/env bash
# End-to-end check of the real Surkhet output in disposable services.
# usage: GEO_PYTHON=/path/venv/bin/python PLAYWRIGHT_DIR=/path/with/node_modules \
#        bash tests/surkhet-e2e.sh OUT_DIR_FROM_geo/surkhet.py
# Run `npm run build` first. Overpass, email, SMS and auto-import stay disabled.
set -euo pipefail
out=$(realpath "$1")
export PATH="$(pg_config --bindir):$PATH"
tmp=$(mktemp -d)
cleanup(){
 if [[ -n "${E2E_LOGS:-}" ]]; then mkdir -p "$E2E_LOGS"; cp "$tmp"/*.log "$E2E_LOGS"/ 2>/dev/null || true; fi
 for pid in ${web_pid:-} ${api_pid:-} ${redis_pid:-}; do kill "$pid" 2>/dev/null || true; done
 if [[ -f "$tmp/db/postmaster.pid" ]]; then pg_ctl -D "$tmp/db" -m fast stop >/dev/null; fi
 node -e 'require("fs").rmSync(process.argv[1],{recursive:true})' "$tmp"
}
trap cleanup EXIT
openssl rand -hex 24 > "$tmp/password"
initdb -D "$tmp/db" -U test --pwfile="$tmp/password" -A scram-sha-256 >/dev/null
pg_ctl -D "$tmp/db" -o "-p ${TEST_PG_PORT:-55438} -k $tmp -h 127.0.0.1" -l "$tmp/log" start >/dev/null
redis-server --bind 127.0.0.1 --port ${TEST_REDIS_PORT:-56389} --dir "$tmp" --save '' > "$tmp/redis.log" &
redis_pid=$!
export DISCOVERY_DIR="$tmp" OSM_LIVE=false OSM_OVERPASS_URL= DISCOVERY_SEARCH_URL= DISCOVERY_SEARCH_TOKEN=
export DATABASE_URL="postgresql://test:$(cat "$tmp/password")@127.0.0.1:${TEST_PG_PORT:-55438}/postgres" REDIS_URL=redis://127.0.0.1:${TEST_REDIS_PORT:-56389} API_PORT=${API_PORT:-3001}
export PUBLIC_SOURCE_HOSTS=www.openstreetmap.org E2E_PASSWORD=$(openssl rand -hex 16)
sleep 1
node dist/migrate.js
node dist/migrate.js
printf '%s' "$E2E_PASSWORD" | node dist/user.js e2e@example.org sales
q(){ psql "$DATABASE_URL" -XAtqc "$1"; }
# Reproduce the earlier state: a disabled live provider and a completed 10-listing Overpass sample.
q "INSERT INTO discovery_providers(id,kind,terms,approval,valid_until,enabled,daily_limit)
   VALUES ('osm-nepal','osm','https://www.openstreetmap.org/copyright','earlier','2026-12-21',false,1)"
old=$(q "INSERT INTO discovery_jobs(actor,provider,approval,filters,state,progress,created_at)
   SELECT id,'osm-nepal','earlier','{\"province\":\"Karnali Pradesh\",\"district\":\"Surkhet\",\"categories\":[\"Hotel\"],\"provider\":\"osm-nepal\"}',
   'completed',100,now()-interval '1 day' FROM users LIMIT 1 RETURNING id")
q "INSERT INTO discovery_results(job_id,name,city,address,district,province,category,verification,sources)
   SELECT '$old','Earlier sample '||i,'Surkhet','Map pin '||i,'Surkhet','Karnali Pradesh','Hotel','unverified',
   ARRAY['https://www.openstreetmap.org/node/'||i] FROM generate_series(1,10) i"
"${GEO_PYTHON:-python3}" geo/load.py "$out" --dry-run
"${GEO_PYTHON:-python3}" geo/load.py "$out" | tee "$tmp/load.json"
node dist/main.js > "$tmp/api.log" 2>&1 &
api_pid=$!
node_modules/.bin/next start web -H 127.0.0.1 -p ${TEST_WEB_PORT:-33123} > "$tmp/web.log" 2>&1 &
web_pid=$!
curl -fsS --retry 20 --retry-all-errors --retry-delay 1 http://127.0.0.1:${TEST_WEB_PORT:-33123}/api/health >/dev/null
NODE_PATH="${PLAYWRIGHT_DIR:-.}/node_modules" E2E_OLD_JOB=$old E2E_VERSION=$(node -p 'require(process.argv[1]).version' "$tmp/load.json") \
  node tests/surkhet-e2e.js
echo "--- database after review"
q "SELECT 'jobs', provider, state, match_count, (SELECT count(*) FROM discovery_results r WHERE r.job_id=j.id),
          (SELECT count(*) FROM discovery_results r WHERE r.job_id=j.id AND lead_id IS NOT NULL)
   FROM discovery_jobs j ORDER BY created_at"
q "SELECT 'lead_sources', url, provider, left(dataset_version,12) FROM lead_sources WHERE provider='geofabrik-nepal'"
q "SELECT 'campaign members', count(*) FROM campaign_leads"
q "SELECT 'business contacts', count(*) FROM business_contacts"
q "SELECT 'network quota rows', count(*) FROM provider_usage"
q "SELECT 'geo_history', operation, status, detail->>'properties' FROM geo_history ORDER BY id"
echo "--- RSS MiB  api $(($(ps -o rss= -p $api_pid)/1024))  web $(($(ps -o rss= -p $web_pid)/1024))"
