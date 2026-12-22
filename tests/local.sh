#!/usr/bin/env bash
set -euo pipefail
export PATH="$(pg_config --bindir):$PATH"
tmp=$(mktemp -d)
# Ports are overridable so the harness can run beside another local instance.
REDIS_PORT=${TEST_REDIS_PORT:-56389} WEB_TEST_PORT=${TEST_WEB_PORT:-33123}
export TEST_WEB_PORT=$WEB_TEST_PORT
cleanup(){
 if [[ -f "$tmp/db/postmaster.pid" ]]; then pg_ctl -D "$tmp/db" -m fast stop; fi
 if [[ -n "${redis_pid:-}" ]]; then kill "$redis_pid" || true; fi
 if [[ -n "${web_pid:-}" ]]; then kill "$web_pid" || true; fi
 node -e 'require("fs").rmSync(process.argv[1],{recursive:true})' "$tmp"
}
trap cleanup EXIT
source tests/postgres.sh
start_test_postgres "$tmp"
redis-server --bind 127.0.0.1 --port $REDIS_PORT --dir "$tmp" --save '' > "$tmp/redis.log" &
redis_pid=$!
export DISCOVERY_DIR="$tmp"
export OSM_LIVE=true OSM_OVERPASS_URL=https://osm.example/interpreter
export REDIS_URL=redis://127.0.0.1:$REDIS_PORT API_PORT=${API_PORT:-3001} PUBLIC_SOURCE_HOSTS=directory.example,www.openstreetmap.org
sleep 1
kill -0 "$redis_pid"
node tests/upgrade.js
node dist/migrate.js
node dist/migrate.js
# Map tooling needs osmium, shapely and psycopg (geo/requirements.txt).
export GEO_PYTHON="${GEO_PYTHON:-python3}"
"$GEO_PYTHON" tests/geo_test.py
node_modules/.bin/next start web -H 127.0.0.1 -p $WEB_TEST_PORT &
web_pid=$!
npm test
# Research worker against the same migrated database (synthetic fixture district only).
GEO_CACHE="$tmp/geo-cache" GEO_WORK="$tmp/geo-work" "$GEO_PYTHON" tests/worker_test.py
