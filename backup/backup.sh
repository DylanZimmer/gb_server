#!/bin/sh
# Backs up what cannot be recreated: the SQLite database (concepts, translations, reviews, accounts)
# and the published pack files. Neo4j is not backed up: its raw source data can be re-imported.
#
#   backup.sh          run forever, one backup every BACKUP_INTERVAL_HOURS (default 24)
#   backup.sh once     one backup, then exit
#
# Settings: BACKUP_KEEP_DAYS (default 14), BACKUP_REMOTE (an rclone path such as "store:codex-backups";
# configure the remote with RCLONE_CONFIG_STORE_* variables). Without BACKUP_REMOTE, copies stay local.
set -eu

SOURCE=/source
TARGET=/backups
INTERVAL_HOURS="${BACKUP_INTERVAL_HOURS:-24}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
REMOTE="${BACKUP_REMOTE:-}"

log() { echo "[backup] $(date -u +%FT%TZ) $*"; }

run_backup() {
  if [ ! -f "$SOURCE/codex_server.db" ]; then
    log "no database yet at $SOURCE/codex_server.db, will check again in 5 minutes"
    return 2
  fi
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  dir="$TARGET/$stamp"
  mkdir -p "$dir"

  # SQLite's backup command makes a consistent copy even while the server is writing.
  sqlite3 "$SOURCE/codex_server.db" ".backup '$dir/codex_server.db'"
  if [ "$(sqlite3 "$dir/codex_server.db" 'PRAGMA integrity_check;')" != "ok" ]; then
    log "integrity check FAILED for $dir/codex_server.db"
    return 1
  fi
  if [ -d "$SOURCE/packs" ]; then
    tar -C "$SOURCE" -czf "$dir/packs.tar.gz" packs
  fi
  log "saved $dir"

  find "$TARGET" -mindepth 1 -maxdepth 1 -type d -mtime +"$KEEP_DAYS" -exec rm -rf {} +

  if [ -n "$REMOTE" ]; then
    rclone copy "$dir" "$REMOTE/$stamp"
    rclone delete --min-age "${KEEP_DAYS}d" "$REMOTE" || true
    log "uploaded to $REMOTE/$stamp"
  fi
}

if [ "${1:-}" = "once" ]; then
  status=0
  run_backup || status=$?
  [ "$status" -eq 2 ] && exit 0
  exit "$status"
fi

log "every ${INTERVAL_HOURS}h, keeping ${KEEP_DAYS} days${REMOTE:+, uploading to $REMOTE}"
while true; do
  status=0
  run_backup || status=$?
  if [ "$status" -eq 2 ]; then
    sleep 300
    continue
  fi
  [ "$status" -ne 0 ] && log "backup failed; will retry next interval"
  sleep "$((INTERVAL_HOURS * 3600))"
done
