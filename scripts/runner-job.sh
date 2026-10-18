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
if [ "$JOB" != monitor ]; then
  before=$(git rev-parse HEAD:package-lock.json 2>/dev/null)
  git pull -q --ff-only || echo "git pull failed: running the code already here"
  [ "$(git rev-parse HEAD:package-lock.json 2>/dev/null)" != "$before" ] && npm ci --silent
fi
q() { npm run -s quant -- "$@"; }
case "$JOB" in
  sweep)   q sweep; q rank; q rank more; q winners; q lookout ;;
  monitor) q monitor ;;
  nightly) q outcomes; q model ;;
  weekly)  q combo 200000; cp data/quant/combo-backtest.json "data/quant/combo-backtest-$(date +%Y-%m-%d)-200k.json"; q combo ;;
  *) echo "unknown job $JOB"; exit 2 ;;
esac
echo "=== $JOB done $(date '+%H:%M:%S')"
