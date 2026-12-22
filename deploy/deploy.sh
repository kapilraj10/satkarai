#!/usr/bin/env bash
# Deploy a git ref with an automatic pre-deploy backup and rollback on failed health checks.
# usage: deploy/deploy.sh [git-ref]        (default: origin/main)
#        deploy/deploy.sh --rollback       (previous ref and the backup taken before the last deploy)
set -euo pipefail
cd "$(dirname "$0")/.."
state=backups/.last-deploy
health(){ for _ in $(seq 1 40); do curl -fsS "http://127.0.0.1:${WEB_PORT:-3000}/api/health" >/dev/null 2>&1 && return 0; sleep 3; done; return 1; }
up(){ docker compose build && docker compose up -d --remove-orphans; }
if [[ "${1:-}" == "--rollback" ]]; then
  [[ -f "$state" ]] || { echo "no previous deploy recorded"; exit 1; }
  read -r previous backup < "$state"
  echo "rolling back to $previous"
  git checkout --detach "$previous"
  up
  if [[ "${ROLLBACK_RESTORE_DB:-no}" == "yes" ]]; then RESTORE_CONFIRM=yes deploy/restore.sh "$backup"; fi
  health && echo "rollback ok ($previous)" || { echo "rollback unhealthy: check docker compose logs"; exit 1; }
  exit 0
fi
ref=${1:-origin/main}
git fetch --tags origin
previous=$(git rev-parse HEAD)
deploy/backup.sh
backup=$(ls -t backups/satkar-*.dump | head -1)
echo "$previous $backup" > "$state"
git checkout --detach "$ref"
up
if health; then
  echo "deploy ok: $(git rev-parse --short HEAD) (previous $previous, backup $backup)"
else
  echo "health check failed; rolling back code to $previous (database left as migrated; see DEPLOYMENT.md)"
  git checkout --detach "$previous"
  up
  health && echo "rolled back" || echo "rollback also unhealthy: check docker compose logs"
  exit 1
fi
