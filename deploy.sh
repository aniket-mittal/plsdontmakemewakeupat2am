#!/usr/bin/env bash
#
# One-shot Fly.io setup.
#
#   ./deploy.sh
#
# Safe to re-run: every step checks whether it has already been done, so a
# second run just redeploys the code.
set -euo pipefail

APP="${FLY_APP:-haas-room-bot}"
REGION="${FLY_REGION:-sjc}"   # San Jose — closest to Berkeley
VOLUME="roombot_data"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

command -v flyctl >/dev/null || {
  echo "flyctl is not installed. Run:  curl -L https://fly.io/install.sh | sh"
  exit 1
}

flyctl auth whoami >/dev/null 2>&1 || {
  echo "Not signed in. Run:  flyctl auth login"
  exit 1
}

say "1/5  App"
if flyctl status --app "$APP" >/dev/null 2>&1; then
  echo "  $APP already exists."
else
  flyctl apps create "$APP"
fi

say "2/5  Volume (holds people, queue, browser profiles)"
if flyctl volumes list --app "$APP" 2>/dev/null | grep -q "$VOLUME"; then
  echo "  $VOLUME already exists."
else
  # 3GB: browser profiles grow with every registered person.
  flyctl volumes create "$VOLUME" --app "$APP" --region "$REGION" --size 3 --yes
fi

say "3/5  Master key (encrypts everyone's EMS password)"
if flyctl secrets list --app "$APP" 2>/dev/null | grep -q ROOMBOT_MASTER_KEY; then
  echo "  Already set — leaving it alone."
  echo "  Changing it would make every stored password undecryptable."
else
  KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")
  flyctl secrets set ROOMBOT_MASTER_KEY="$KEY" --app "$APP"
  echo
  echo "  Keep a copy somewhere safe — without it, stored passwords are lost:"
  echo "    $KEY"
fi

say "4/5  Deploy"
flyctl deploy --app "$APP" --ha=false

say "5/5  Ready"
echo "  https://$APP.fly.dev"
echo
echo "  Next:"
echo "    1. Open the URL and add yourself under \"Manage people\"."
echo "    2. Copy your own access link (you are the organiser)."
echo "    3. Add everyone else and send each person their link privately."
echo
echo "  If you ever lose a link:  flyctl ssh console --app $APP -C 'node src/link.js'"
