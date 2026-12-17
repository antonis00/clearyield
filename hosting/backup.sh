#!/usr/bin/env bash
# Copies ClearYield's database out of the running app, safely while it writes, into BACKUP_DIR
# (default ~/backups/clearyield) and keeps the newest KEEP (default 14). The market data cache isn't copied:
# the app downloads it again. Nightly from cron (see HOSTING.md); deploy.sh runs it before every update.
#   hosting/backup.sh [label]
set -euo pipefail
cd "$(dirname "$0")/.."

dest=${BACKUP_DIR:-$HOME/backups/clearyield}
keep=${KEEP:-14}
label=${1:-nightly}
compose="docker compose -f hosting/compose.yaml"
mkdir -p "$dest"

if ! $compose ps --status running --services 2>/dev/null | grep -qx clearyield; then
  echo "ClearYield isn't running: nothing to back up." >&2
  exit 0
fi

stamp=$(date +%Y-%m-%d_%H%M)
# SQLite's own backup: a consistent copy even while the app writes
$compose exec -T clearyield python - <<'PY'
import sqlite3
src = sqlite3.connect("/app/data/clearyield.db")
dst = sqlite3.connect("/tmp/clearyield-backup.db")
src.backup(dst)
dst.close()
src.close()
PY
$compose exec -T clearyield sh -c 'cat /tmp/clearyield-backup.db && rm -f /tmp/clearyield-backup.db' \
  | gzip > "$dest/clearyield-$label-$stamp.db.gz.part"
mv "$dest/clearyield-$label-$stamp.db.gz.part" "$dest/clearyield-$label-$stamp.db.gz"
# The password file (a hash, and the key that signs sign-ins), so a restore keeps the same password
$compose exec -T clearyield cat /app/data/password.json > "$dest/password.json.part" 2>/dev/null \
  && mv "$dest/password.json.part" "$dest/password.json" || rm -f "$dest/password.json.part"

# Keep the newest $keep of this label
ls -1t "$dest"/clearyield-"$label"-*.db.gz 2>/dev/null | tail -n +"$((keep + 1))" | xargs -r rm -f
echo "Backed up to $dest/clearyield-$label-$stamp.db.gz"
