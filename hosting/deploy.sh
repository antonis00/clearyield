#!/usr/bin/env bash
# Builds and starts ClearYield on a Linux server, or updates it: the Linux counterpart of backend/update.py.
#   hosting/deploy.sh               pull the branch this copy follows, back up, rebuild, restart, check
#   hosting/deploy.sh --if-changed  the same, only when the branch has moved (the 5-minute timer uses this)
#   hosting/deploy.sh --no-pull     rebuild and restart what's here
# A version that doesn't answer within two minutes is undone: the previous code and image come back.
set -euo pipefail
cd "$(dirname "$0")/.."

pull=1 if_changed=0
for arg in "$@"; do
  case $arg in
    --no-pull) pull=0 ;;
    --if-changed) if_changed=1 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done
compose="docker compose -f hosting/compose.yaml"
# The app runs as this account, so the files in data/ stay this account's
export APP_UID=$(id -u) APP_GID=$(id -g)
say() { echo "[$(date '+%F %T')] $*"; }

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Made .env from .env.example. Set CLEARYIELD_HOST to ClearYield's domain (and your AI and SMTP settings), then run this again." >&2
  exit 1
fi
host=$(grep -E '^CLEARYIELD_HOST=' .env | tail -1 | cut -d= -f2- | tr -d '\r" ' || true)
if [ -z "$host" ]; then
  echo "Set CLEARYIELD_HOST in .env to ClearYield's domain, e.g. CLEARYIELD_HOST=clearyield.example.com" >&2
  exit 1
fi
mkdir -p data

old=$(git rev-parse HEAD)
if [ "$pull" = 1 ]; then
  git fetch -q origin
  upstream=$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}')
  target=$(git rev-parse "$upstream")
  if [ "$if_changed" = 1 ]; then
    [ "$target" = "$old" ] && exit 0
    # A version that failed once isn't tried again every five minutes
    grep -qs "^$target " data/update-failed.txt && exit 0
  fi
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    say "This copy has changed files: not updating (git status shows them)." >&2
    exit 1
  fi
  git merge -q --ff-only "$upstream"
fi
new=$(git rev-parse HEAD)
say "Deploying $(git log -1 --format='%h %s')"

docker network inspect web >/dev/null 2>&1 || docker network create web >/dev/null
hosting/backup.sh before-update || say "Backup before the update failed; carrying on (the nightly copies are kept)."
docker image inspect clearyield:latest >/dev/null 2>&1 && docker tag clearyield:latest clearyield:previous
$compose build --pull -q
# Files copied in by another account (or by an older setup) become this account's
$compose run --rm --no-deps -T --user root --entrypoint chown clearyield -R "$APP_UID:$APP_GID" /app/data
$compose up -d

answers() {
  $compose exec -T clearyield python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://localhost:8001/login', timeout=14).status == 200 else 1)" >/dev/null 2>&1
}
for _ in $(seq 60); do answers && break; sleep 2; done
if ! answers; then
  say "This version doesn't answer: going back to $(git log -1 --format=%h "$old")." >&2
  $compose logs --tail 40 clearyield >&2 || true
  echo "$new $(date -u +%FT%TZ)" > data/update-failed.txt
  [ "$new" != "$old" ] && git reset -q --keep "$old"
  if docker image inspect clearyield:previous >/dev/null 2>&1; then
    docker tag clearyield:previous clearyield:latest
    $compose up -d --force-recreate
  fi
  exit 1
fi
rm -f data/update-failed.txt

hosting/proxy/install.sh clearyield CLEARYIELD_DOMAIN "$host"
say "ClearYield is up at https://$host"
