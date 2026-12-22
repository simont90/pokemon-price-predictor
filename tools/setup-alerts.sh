#!/bin/bash
# Phone alerts: gives the worker your Apple push key and deploys it.
#
#   bash tools/setup-alerts.sh
#
# Before running it, create the key at developer.apple.com > Certificates,
# Identifiers & Profiles > Keys > +, tick Apple Push Notifications service
# (APNs), press Configure and choose Production, and download it. A Sandbox key
# only reaches builds run from Xcode, never ones from TestFlight. The file is found in Downloads by itself. To say
# which one, or your team ID, pass them:
#
#   bash tools/setup-alerts.sh ~/Downloads/AuthKey_ABC1234567.p8 TEAMID1234
#
# The key goes straight to Cloudflare. It is never printed or put in the repo.
set -euo pipefail
cd "$(dirname "$0")/.."
WORKER=https://pokemon-marketplace.simontariq.workers.dev
stop() { echo "Stopped: $1" >&2; exit 1; }

key="${1:-$(ls -t "$HOME"/Downloads/AuthKey_*.p8 2>/dev/null | head -1 || true)}"
[ -n "$key" ] && [ -f "$key" ] || stop "no AuthKey_XXXXXXXXXX.p8 in Downloads. Create one first (see the top of this file)."
grep -q "BEGIN PRIVATE KEY" "$key" || stop "$key is not an Apple key file."
key_id=$(basename "$key" .p8); key_id=${key_id#AuthKey_}; key_id=${key_id%% *}
[[ "$key_id" =~ ^[A-Z0-9]{10}$ ]] || read -rp "Key ID (10 characters, shown beside the key): " key_id
[[ "$key_id" =~ ^[A-Z0-9]{10}$ ]] || stop "the key ID should be 10 letters and numbers."

# Xcode wrote the team into the project when you picked it.
team="${2:-$(sed -n 's/.*DEVELOPMENT_TEAM = "\{0,1\}\([A-Z0-9]\{10\}\)"\{0,1\};.*/\1/p' ios/PricePredictor.xcodeproj/project.pbxproj | head -1)}"
[[ "$team" =~ ^[A-Z0-9]{10}$ ]] || read -rp "Team ID (10 characters, developer.apple.com > Membership details): " team
[[ "$team" =~ ^[A-Z0-9]{10}$ ]] || stop "the team ID should be 10 letters and numbers."

echo "Key $key_id, team $team."
case "$(node tools/check-push-key.mjs "$key" "$key_id" "$team" 2>/dev/null || true)" in
  BadDeviceToken) echo "Apple accepts this key." ;;                # the made-up phone was refused, not the key
  BadEnvironmentKey*) stop "Apple says this key is for testing only (Sandbox), and TestFlight apps need a Production one. At developer.apple.com > Keys, press +, tick Apple Push Notifications service, press Configure and choose Production. Download it and run this again: the newest key in Downloads is used." ;;
  InvalidProviderToken) stop "Apple does not recognise key $key_id for team $team. Check the key has not been revoked and belongs to that team." ;;
  TopicDisallowed) stop "this key is not allowed to send to com.simontariq.pokepredictor. Make a Team Scoped one." ;;
  *) echo "Could not check the key with Apple just now, carrying on." ;;
esac
echo "1 of 3  Installing the worker's parts"
npm install --no-audit --no-fund --silent
echo "2 of 3  Deploying the worker"
npx wrangler deploy
echo "3 of 3  Giving it the push key"
npx wrangler secret put APNS_KEY < "$key"
printf '%s' "$key_id" | npx wrangler secret put APNS_KEY_ID
printf '%s' "$team" | npx wrangler secret put APNS_TEAM_ID

echo
[ "$(curl -s -m 20 "$WORKER/health")" = ok ] && echo "Worker: running" || echo "Worker: no answer from $WORKER/health"
code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' "$WORKER/alerts" || true)
[ "$code" = 401 ] && echo "Alerts: live" || echo "Alerts: got $code, expected 401. Give it a minute and run this again."
npx wrangler secret list 2>/dev/null | grep -q ANTHROPIC_API_KEY && echo "Label reading: ready" || echo "Label reading: no ANTHROPIC_API_KEY on the worker, so alerts will say to check the photo yourself."
echo "Next: install the new build from TestFlight, then open More > Settings > Alerts and tap Turn on."
