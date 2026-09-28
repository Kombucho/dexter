#!/bin/sh
# Deploy Dexter (PAPER MODE ONLY) to the `dexter` Fly sprite and run it as sprite-env services.
#
# Why services: processes started with `sprite exec` die when the sprite sleeps; services are restarted by the
# sprite on wake and on crash. Why a tarball: the tracked tree (git archive HEAD) goes up through `sprite exec`'s
# stdin, so no GitHub token ever lands on the sprite.
# Secrets: only an allowlist of keys is copied from .env.local (0600). Wallet keys and live switches are
# refused outright: this script must never arm live trading.
#
# usage: scripts/deploy-sprite.sh [sprite-name]     (default: dexter)
set -eu
S="${1:-dexter}"
cd "$(dirname "$0")/.."
X="sprite exec -s $S --"

echo "== code (git archive HEAD)"
git archive --format=tar HEAD | $X sh -c 'mkdir -p ~/dexter && tar -x -C ~/dexter'

echo "== secrets (allowlist only)"
# DEXTER_OWNER_ADDRESS is public (Pedro's payout address); the bot's own key never leaves via this script.
ALLOW='^(HELIUS_API_KEY|JEV_API_KEY|BROWSERBASE_API_KEY|BROWSERBASE_PROJECT_ID|TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|DEXTER_OWNER_ADDRESS)='
if grep -Eq '^(DEXTER_BOT_KEY|DEXTER_BOT_KEYFILE|LIVE|LIVE_ARMED)=' .env.local; then
  echo "note: wallet/live keys exist locally and are deliberately NOT copied"
fi
grep -E "$ALLOW" .env.local | $X sh -c 'umask 077; cat > ~/dexter/.env.local; chmod 600 ~/dexter/.env.local; echo "  $(wc -l < ~/dexter/.env.local) keys"'
if [ -f "$HOME/.config/gmgn/.env" ]; then
  $X sh -c 'mkdir -p ~/.config/gmgn && chmod 700 ~/.config/gmgn'
  $X sh -c 'umask 077; cat > ~/.config/gmgn/.env; chmod 600 ~/.config/gmgn/.env' < "$HOME/.config/gmgn/.env"
  echo "  gmgn read-only key copied"
fi

echo "== dependencies"
$X sh -c 'cd ~/dexter && npm ci --no-audit --no-fund --loglevel=error && (command -v gmgn-cli >/dev/null || npm i -g gmgn-cli@1.5.2 --loglevel=error) && mkdir -p data/lp'

echo "== services (restart on crash and on wake)"
svc() { # name, npm script
  $X sprite-env services delete "$1" >/dev/null 2>&1 || true
  $X sprite-env services create "$1" --cmd npm --args "run,-s,$2" --dir /home/sprite/dexter --no-stream >/dev/null
  echo "  $1 → npm run $2"
}
svc dexter-paper lp:paper
svc dexter-notify lp:notify
svc dexter-keepalive lp:keepalive
$X sprite-env services list
