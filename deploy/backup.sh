#!/usr/bin/env bash
# Database backup: compressed custom-format pg_dump, kept for BACKUP_KEEP_DAYS (default 14).
# usage: deploy/backup.sh [backup-dir]     cron: 15 2 * * * cd /opt/satkar && deploy/backup.sh >> backups/backup.log 2>&1
set -euo pipefail
cd "$(dirname "$0")/.."
dir=${1:-backups}
keep=${BACKUP_KEEP_DAYS:-14}
mkdir -p "$dir"
chmod 700 "$dir"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
file="$dir/satkar-$stamp.dump"
docker compose exec -T db pg_dump -U satkar -d satkar -Fc --no-owner > "$file.part"
# A dump that pg_restore cannot list is not a backup.
docker compose exec -T db pg_restore --list < "$file.part" > /dev/null
mv "$file.part" "$file"
sha256sum "$file" > "$file.sha256"
find "$dir" -name 'satkar-*.dump*' -mtime +"$keep" -delete
echo "backup ok: $file ($(du -h "$file" | cut -f1))"
