#!/usr/bin/env bash
set -euo pipefail
export PATH="$(pg_config --bindir):$PATH"
tmp=$(mktemp -d)
# Ports are overridable so the harness can run beside another local instance.
PG_PORT=${TEST_PG_PORT:-55438} REDIS_PORT=${TEST_REDIS_PORT:-56389} WEB_TEST_PORT=${TEST_WEB_PORT:-33123}
export TEST_WEB_PORT=$WEB_TEST_PORT
cleanup(){
 if [[ -f "$tmp/db/postmaster.pid" ]]; then pg_ctl -D "$tmp/db" -m fast stop; fi
 if [[ -n "${redis_pid:-}" ]]; then kill "$redis_pid" || true; fi
 if [[ -n "${web_pid:-}" ]]; then kill "$web_pid" || true; fi
 node -e 'require("fs").rmSync(process.argv[1],{recursive:true})' "$tmp"
}
trap cleanup EXIT
echo "$(openssl rand -hex 24)" > "$tmp/password"
initdb -D "$tmp/db" -U test --pwfile="$tmp/password" -A scram-sha-256 >/dev/null
pg_ctl -D "$tmp/db" -o "-p $PG_PORT -k $tmp -h 127.0.0.1" -l "$tmp/log" start
redis-server --bind 127.0.0.1 --port $REDIS_PORT --dir "$tmp" --save '' > "$tmp/redis.log" &
redis_pid=$!
export DISCOVERY_DIR="$tmp"
export OSM_LIVE=true OSM_OVERPASS_URL=https://osm.example/interpreter
export DATABASE_URL="postgresql://test:$(cat "$tmp/password")@127.0.0.1:$PG_PORT/postgres" REDIS_URL=redis://127.0.0.1:$REDIS_PORT API_PORT=${API_PORT:-3001} PUBLIC_SOURCE_HOSTS=directory.example,www.openstreetmap.org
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
