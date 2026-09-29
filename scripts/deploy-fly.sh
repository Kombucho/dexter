#!/bin/sh
# Deploy Dexter (PAPER MODE) to an always-on Fly Machine. Needs flyctl and a one-time `fly auth login` by Pedro.
#   1. creates the app + a 1 GB volume for data/ on first run
#   2. sets secrets from an allowlist of .env.local keys (+ the read-only GMGN key as GMGN_ENV)
#   3. deploys one machine and keeps exactly one running (no autostop: there is no HTTP service to wake it)
# Refuses to ship wallet keys or live switches; arming live trading is a separate, explicit step.
set -eu
cd "$(dirname "$0")/.."
APP=$(sed -n 's/^app = "\(.*\)"/\1/p' fly.toml)
command -v fly >/dev/null || { echo "install flyctl: brew install flyctl, then: fly auth login"; exit 1; }
fly auth whoami >/dev/null 2>&1 || { echo "run: fly auth login"; exit 1; }

fly apps list --json | grep -q "\"$APP\"" || fly apps create "$APP"
fly volumes list -a "$APP" --json | grep -q dexter_data || fly volumes create dexter_data -a "$APP" --region iad --size 1 --yes

ALLOW='^(HELIUS_API_KEY|JEV_API_KEY|ANTHROPIC_API_KEY|BROWSERBASE_API_KEY|BROWSERBASE_PROJECT_ID|TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|DEXTER_OWNER_ADDRESS)='
{ grep -E "$ALLOW" .env.local; [ -f "$HOME/.config/gmgn/.env" ] && printf 'GMGN_ENV=%s\n' "$(sed ':a;N;$!ba;s/\n/\\n/g' "$HOME/.config/gmgn/.env")"; } | fly secrets import -a "$APP" --stage
fly deploy -a "$APP" --ha=false
fly scale count 1 -a "$APP" --yes
fly logs -a "$APP" --no-tail | tail -20
