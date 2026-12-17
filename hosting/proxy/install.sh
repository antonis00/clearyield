#!/usr/bin/env bash
# Sets up (or updates) the server's shared Caddy proxy and adds one app's site to it.
#   hosting/proxy/install.sh <app> <DOMAIN_VARIABLE> <domain>
# e.g. hosting/proxy/install.sh clearyield CLEARYIELD_DOMAIN clearyield.example.com
# Called by each app's deploy.sh. The proxy lives in PROXY_DIR (default ~/proxy); its .env holds the domains and
# ACME_EMAIL, the address Let's Encrypt writes to about certificates.
set -euo pipefail

app=$1 var=$2 domain=$3
here=$(cd "$(dirname "$0")" && pwd)
dir=${PROXY_DIR:-$HOME/proxy}

mkdir -p "$dir/sites"
cp "$here/compose.yaml" "$here/Caddyfile" "$dir/"
cp "$here/sites/$app.caddy" "$dir/sites/"
touch "$dir/.env"

# Sets NAME=value in the proxy's .env, replacing an older value
set_var() {
  grep -v "^$1=" "$dir/.env" > "$dir/.env.new" || true
  echo "$1=$2" >> "$dir/.env.new"
  mv "$dir/.env.new" "$dir/.env"
}
set_var "$var" "$domain"
if ! grep -q "^ACME_EMAIL=." "$dir/.env"; then
  if [ -n "${ACME_EMAIL:-}" ]; then
    set_var ACME_EMAIL "$ACME_EMAIL"
  else
    echo "Add ACME_EMAIL=you@example.com to $dir/.env (Let's Encrypt writes there if a certificate has a problem), then run this again." >&2
    exit 1
  fi
fi

docker network inspect web >/dev/null 2>&1 || docker network create web >/dev/null
docker compose -f "$dir/compose.yaml" up -d --quiet-pull
# Picks up a new or changed site file without dropping connections (Caddy may still be starting)
for try in 1 2 3 4 5 6 7 8 9 10; do
  docker compose -f "$dir/compose.yaml" exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 && break
  [ "$try" = 10 ] && { echo "Caddy didn't take the new sites: docker compose -f $dir/compose.yaml logs caddy" >&2; exit 1; }
  sleep 2
done
echo "Proxy: https://$domain -> $app"
