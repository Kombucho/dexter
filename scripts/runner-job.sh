#!/bin/zsh
# Dexter's scheduled jobs (18 Oct: Pedro asked for sweeps three times a day, the day's winners watched in between, nightly
# scoring, a weekly combined backtest). launchd can't read ~/Desktop, so this runs in ~/dexter-runner (a clone of the
# branch, pulled before each job); Desktop's data/quant is a link to the runner's, so both see one history and one lock.
#   runner-job.sh sweep | monitor | nightly | weekly
set -u
JOB=${1:?job}
RUNNER="$HOME/dexter-runner"
export PATH="$HOME/.local/share/fnm/node-versions/v22.22.1/installation/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin"
cd "$RUNNER" || exit 1
mkdir -p logs
LOG="logs/$JOB-$(date +%Y-%m-%d).log"
exec >>"$LOG" 2>&1
echo "=== $JOB $(date '+%Y-%m-%d %H:%M:%S %Z')"
if [ "$JOB" != monitor ] && [ -z "${DEXTER_PULLED:-}" ]; then
  before=$(git rev-parse HEAD:package-lock.json 2>/dev/null) self=$(git rev-parse HEAD:scripts/runner-job.sh 2>/dev/null)
  git pull -q --ff-only || echo "git pull failed: running the code already here"
  [ "$(git rev-parse HEAD:package-lock.json 2>/dev/null)" != "$before" ] && npm ci --silent
  # 19 Oct: zsh had already read this script when the pull changed it, so the 15:00 sweep ran the old steps; restart once
  [ "$(git rev-parse HEAD:scripts/runner-job.sh 2>/dev/null)" != "$self" ] && { echo "--- runner script changed: restarting"; DEXTER_PULLED=1 exec "$RUNNER/scripts/runner-job.sh" "$JOB"; }
fi
q() { npm run -s quant -- "$@"; }
nightly() { q outcomes; q model; }
weekly() { q combo 200000; cp data/quant/combo-backtest.json "data/quant/combo-backtest-$(date +%Y-%m-%d)-200k.json"; q combo; }
# 19 Oct: the Mac sleeps every night with Pedro, so a 03:30 nightly or a Sunday 05:00 weekly never fires. The day's first
# sweep runs the nightly scoring first, and the weekly combo runs after a sweep once the last one is 6+ days old.
case "$JOB" in
  sweep)
    if [ ! -e logs/nightly-done-$(date +%Y-%m-%d) ]; then
      echo "--- nightly (catch-up)"; nightly && touch logs/nightly-done-$(date +%Y-%m-%d)
    fi
    q sweep; q rank; q rank more; q winners; q lookout; q calib # grades the cards that turned 24h old since the last sweep (cheap: settled grades are kept)
    if [ -z "$(find logs -name 'weekly-done' -mtime -6 2>/dev/null)" ]; then
      echo "--- weekly (catch-up)"; weekly && touch logs/weekly-done
    fi ;;
  monitor) q monitor ;;
  nightly) nightly && touch logs/nightly-done-$(date +%Y-%m-%d) ;;
  weekly)  weekly && touch logs/weekly-done ;;
  *) echo "unknown job $JOB"; exit 2 ;;
esac
echo "=== $JOB done $(date '+%H:%M:%S')"
