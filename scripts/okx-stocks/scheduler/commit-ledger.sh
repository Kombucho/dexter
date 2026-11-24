#!/bin/bash
# Daily close: commit ledger + futures snapshots + gate decision + log-only context/shadow files on the stocks branch,
# push via gh credentials.
set -euo pipefail
export TZ=Europe/Rome
ROOT=/workspace/dexter
cd "$ROOT"
python3 scripts/okx-stocks/review.py || true
day="$(date +%F)"
# Log-only shadow rules (Nasdaq gate variants, adverse-open exit); never blocks the commit.
timeout 300 python3 scripts/okx-stocks/shadow.py "$day" || echo "$(date '+%F %T %Z') shadow.py failed (log-only, continuing)"
paths=(data/okx-stocks/ledger.jsonl data/okx-stocks/futures.jsonl)
[ -f "data/okx-stocks/gate-$day.json" ] && paths+=("data/okx-stocks/gate-$day.json")
# Log-only context snapshots and shadow evaluations (any session, incl. backfills and tomorrow's early snapshot).
for f in data/okx-stocks/context.jsonl data/okx-stocks/shadow.jsonl data/okx-stocks/context-*.json data/okx-stocks/shadow-*.json; do
  [ -f "$f" ] && paths+=("$f")
done
git add -- "${paths[@]}"
if git diff --cached --quiet; then
  echo "$(date '+%F %T %Z') nothing to commit"
  exit 0
fi
msg="OKX ledger: $day close"
git -c user.name=Kombucho -c user.email=231247607+Kombucho@users.noreply.github.com commit -m "$msg"
if git push origin stocks; then
  echo "$(date '+%F %T %Z') pushed $msg"
else
  echo "$(date '+%F %T %Z') commit created locally, but git push failed."
  exit 1
fi
