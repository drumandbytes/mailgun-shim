#!/usr/bin/env bash
# Live smoke test: send one message through the shim, then poll its events.
# Usage: SHIM_API_KEY=... ./smoke.sh <recipient> <base-url> <domain>   (e.g. https://mail.example.com example.com)
set -euo pipefail

to=${1:?usage: SHIM_API_KEY=... ./smoke.sh <recipient> <base-url> <domain>}
base=${2:?base url, e.g. https://mail.example.com}
domain=${3:?sending domain, e.g. example.com}
: "${SHIM_API_KEY:?set SHIM_API_KEY}"
auth="api:$SHIM_API_KEY"

echo "--- send"
curl -sS -u "$auth" "$base/v3/$domain/messages" \
  --form-string "from=Smoke Test <test@$domain>" --form-string "to=$to" \
  --form-string "subject=shim smoke test for %recipient.name%" \
  --form-string 'html=<p>Hi %recipient.name%, this went through the Mailgun shim.</p>' \
  --form-string 'text=Hi %recipient.name%, this went through the Mailgun shim.' \
  --form-string "recipient-variables={\"$to\":{\"name\":\"there\"}}" \
  --form-string 'h:List-Unsubscribe=<mailto:unsubscribe@'"$domain"'>' \
  --form-string 'o:tag=smoke' -w '\n'

for i in 1 2 3 4 5 6; do
  sleep 10
  echo "--- events (try $i)"
  out=$(curl -sS -u "$auth" "$base/v3/$domain/events?event=delivered%20OR%20failed&tags=smoke&limit=5")
  echo "$out" | jq -c '.items[] | {event, recipient, id: .message.headers."message-id", ts: .timestamp}'
  [ "$(echo "$out" | jq '.items | length')" -gt 0 ] && exit 0
done
echo "no events after 60s" >&2
exit 1
