#!/usr/bin/env bash
# Restore a backup made by deploy/backup.sh. Replaces ALL data in the satkar database.
# usage: deploy/restore.sh backups/satkar-YYYYMMDDTHHMMSSZ.dump
set -euo pipefail
cd "$(dirname "$0")/.."
file=${1:?usage: deploy/restore.sh BACKUP_FILE}
[[ -f "$file.sha256" ]] && sha256sum -c "$file.sha256"
docker compose exec -T db pg_restore --list < "$file" > /dev/null
if [[ "${RESTORE_CONFIRM:-}" != "yes" ]]; then
  read -r -p "Replace all data in the satkar database with $file? Type yes: " answer
  [[ "$answer" == "yes" ]] || { echo "aborted"; exit 1; }
fi
docker compose stop web worker api
docker compose exec -T db psql -U satkar -d postgres -v ON_ERROR_STOP=1 \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='satkar' AND pid<>pg_backend_pid();" \
  -c "DROP DATABASE satkar;" -c "CREATE DATABASE satkar OWNER satkar;"
docker compose exec -T db pg_restore -U satkar -d satkar --no-owner --exit-on-error < "$file"
docker compose up -d api worker web
echo "restore ok: $file"
