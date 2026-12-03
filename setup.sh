#!/usr/bin/env bash
# One-time provisioning: D1, Queue, Email Sending event subscription, secret, deploy.
# Usage: ./setup.sh <sending-domain> [zone-id] [host]
#   sending-domain must already be onboarded to Email Sending; host (e.g. mail.example.com) becomes the
#   Worker's custom domain through `routes` in wrangler.toml.
set -euo pipefail
cd "$(dirname "$0")"

domain=${1:?usage: ./setup.sh <sending-domain>}
w="npx wrangler"

zone_id=${2:-}
if [ -z "$zone_id" ] && [ -n "${CLOUDFLARE_API_TOKEN:-}" ]; then
  zone_id=$(curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/zones?name=$domain" | jq -r '.result[0].id // empty')
fi
[ -n "$zone_id" ] || { echo "zone id needed: ./setup.sh $domain <zone-id> (dashboard > zone Overview), or export CLOUDFLARE_API_TOKEN" >&2; exit 1; }
$w email sending list "$domain" 2>/dev/null | grep -q " $domain " || { echo "$domain is not onboarded: wrangler email sending enable $domain" >&2; exit 1; }

$w d1 create mailgun-shim || true
db_id=$($w d1 list --json | jq -r '.[] | select(.name=="mailgun-shim") | .uuid')
sed -i.bak "s/^database_id = .*/database_id = \"$db_id\"/" wrangler.toml && rm wrangler.toml.bak

host=${3:-}
if [ -n "$host" ]; then
  sed -i.bak "s|^# routes = .*|routes = [{ pattern = \"$host\", custom_domain = true }]|" wrangler.toml && rm wrangler.toml.bak
fi

$w d1 migrations apply mailgun-shim --remote
$w queues create email-sending-events || true
$w queues subscription create email-sending-events --source email.sending \
  --domain "$domain" --zone-id "$zone_id" \
  --events message.delivered,message.bounced,message.failed,message.rejected,message.complained

$w deploy
key=$(openssl rand -hex 32)
printf '%s' "$key" | $w secret put SHIM_API_KEY
echo
echo "Ghost: bulkEmail__mailgun__apiKey=$key"
