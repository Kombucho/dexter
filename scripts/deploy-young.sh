#!/bin/sh
# Deploy the young hunter (PAPER) to its always-on Fly Machine, app from fly.young.toml. Needs `fly auth login` once.
# Secrets: an allowlist from .env.local, ~/.config/dexter/{rpc,anthropic}.env, Karma's .env.local (only what Dexter
# lacks) and the read-only GMGN key. Wallet keys and live switches are never shipped by this script.
set -eu
cd "$(dirname "$0")/.."
CFG=fly.young.toml
APP=$(sed -n 's/^app = "\(.*\)"/\1/p' $CFG)
KARMA=${KARMA_DIR:-$HOME/Desktop/03_Code/Karma}
command -v fly >/dev/null || { echo "install flyctl: brew install flyctl, then: fly auth login"; exit 1; }
fly auth whoami >/dev/null 2>&1 || { echo "run: fly auth login"; exit 1; }

fly apps list --json | grep -q "\"$APP\"" || fly apps create "$APP"
fly volumes list -a "$APP" --json | grep -q young_data || fly volumes create young_data -a "$APP" --region iad --size 1 --yes

ALLOW='^(HELIUS_API_KEY|JEV_API_KEY|SUPABASE_URL|SUPABASE_SECRET_KEY|TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|DEXTER_OWNER_ADDRESS|ANTHROPIC_API_KEY|SOLANA_RPC_URL|SOLANA_RPC_RPS|SOLANA_RPC_EXTRA_URLS|PUBLICNODE_SOLANA_URL)='
DENY='^(DEXTER_BOT_KEY|DEXTER_BOT_KEYFILE|LIVE|YOUNG_LIVE|LIVE_ARMED)='
TMP=$(mktemp); trap 'rm -f "$TMP"' EXIT; chmod 600 "$TMP"
# Later sources only add keys earlier ones lack (same precedence as `npm run young` + karmaEnv on the Mac).
for f in .env.local "$HOME/.config/dexter/rpc.env" "$HOME/.config/dexter/anthropic.env" "$KARMA/.env.local"; do
  [ -f "$f" ] || continue
  grep -E "$ALLOW" "$f" | grep -Ev "$DENY" | while IFS= read -r l; do k=${l%%=*}; grep -q "^$k=" "$TMP" || printf '%s\n' "$l" >> "$TMP"; done
done
[ -f "$HOME/.config/gmgn/.env" ] && printf 'GMGN_ENV=%s\n' "$(sed ':a;N;$!ba;s/\n/\\n/g' "$HOME/.config/gmgn/.env")" >> "$TMP"
echo "secrets: $(cut -d= -f1 "$TMP" | tr '\n' ' ')"
fly secrets import -a "$APP" --stage < "$TMP"
fly deploy -c $CFG -a "$APP" --ha=false
fly scale count 1 -a "$APP" --yes
fly logs -a "$APP" --no-tail | tail -20
