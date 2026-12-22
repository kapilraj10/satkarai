#!/usr/bin/env bash
# Isolate credentials, images, volumes and host ports from any deployed stack.
set -euo pipefail
cd "$(dirname "$0")/.."
project="satkar-ci-$(openssl rand -hex 8)"
export SATKAR_IMAGE="satkar:$project" SATKAR_GEO_IMAGE="satkar-geo:$project"
export WEB_PORT=0
APP_SECRET=$(openssl rand -hex 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
export APP_SECRET POSTGRES_PASSWORD
unset DISCOVERY_SEARCH_URL DISCOVERY_SEARCH_TOKEN PUBLIC_SOURCE_HOSTS OSM_LIVE OSM_OVERPASS_URL
compose() {
  docker compose --env-file /dev/null -p "$project" -f compose.yaml -f tests/docker.override.yaml "$@"
}
cleanup() {
  if [[ $? != 0 ]]; then compose ps -a; fi
  compose down --volumes --timeout 10
}
compose config -q
trap cleanup EXIT
compose build api worker
compose up --no-build --wait --wait-timeout 180 api worker web

sql() {
  compose exec -T db psql -XAt -v ON_ERROR_STOP=1 -U satkar -c "$1"
}
compose exec -T api node dist/migrate.js
diff -u <(printf '%s\n' db/*.sql | sed 's|^db/||' | LC_ALL=C sort) \
        <(sql 'SELECT name FROM migrations' | LC_ALL=C sort)
[[ $(compose exec -T redis redis-cli ping) == PONG ]]
compose exec -T web node -e "
  fetch('http://127.0.0.1:3000/api/health', {signal: AbortSignal.timeout(5000)})
    .then(async r => { if (!r.ok || (await r.json()).ready !== true) throw Error('API proxy failed') })"
for attempt in {1..30}; do
  if [[ $(sql "SELECT count(*) FROM worker_status WHERE name='maps' AND heartbeat_at > now()-interval '2 minutes' AND detail->>'state' IN ('idle','disabled')") == 1 ]]; then
    compose ps
    exit 0
  fi
  sleep 1
done
echo 'Missing worker heartbeat' >&2
exit 1
