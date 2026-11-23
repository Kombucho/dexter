#!/bin/bash
# OKX paper session for one US cash day. Times are Europe/Rome (box clock).
# book.py: 15:20, then every 30 min through 22:20, plus 22:30 (unchanged).
# futures.py: 9:15 ET (15:15 Europe/Rome while both on standard/summer time). Pre-open snapshot that writes the
#   LIVE futures gate file data/okx-stocks/gate-DATE.json (from 24 Nov 2026). A failure cannot delay book/paper;
#   no gate file = fail-open (logged by book.py/paper.py).
# paper.py: started at 9:20 ET (15:20 Europe/Rome; computed from ET so the US/EU DST-gap weeks are right too);
#   it waits for 9:30 ET and exits around 16:00 ET. If it starts after 9:36 ET it logs late_start_skip and takes
#   no ORB entries that day (no replay fills).
# Public market data only. Does not place real orders and does not load OKX keys.
set -euo pipefail
export TZ=Europe/Rome
ROOT=/workspace/dexter
SCR="$ROOT/scripts/okx-stocks"
RUN=/workspace/dexter-handoff/run
LOGDIR=/workspace/dexter-handoff/logs
mkdir -p "$LOGDIR"
cd "$ROOT"

exec 9>"$RUN/okx-weekday.lock"
if ! flock -n 9; then
  echo "$(date '+%F %T %Z') already running" | tee -a "$LOGDIR/scheduler.log"
  exit 0
fi

dow=$(date +%u)
if [[ "$dow" -gt 5 ]]; then
  echo "$(date '+%F %T %Z') weekend, skip" | tee -a "$LOGDIR/scheduler.log"
  exit 0
fi

wait_until() {
  local target now
  target=$(date -d "today $1" +%s)
  now=$(date +%s)
  if (( now > target )); then
    echo "$(date '+%F %T %Z') $1 already passed, running now if this is a book slot catch-up? no, skip wait only"
    return 0
  fi
  echo "$(date '+%F %T %Z') waiting until $1 Europe/Rome ($(( target - now ))s)" | tee -a "$LOGDIR/scheduler.log"
  # Poll in short steps: one long sleep stalled when the machine paused.
  while (( $(date +%s) < target )); do sleep 5; done
}

run_book() {
  echo "$(date '+%F %T %Z') book.py start" | tee -a "$LOGDIR/scheduler.log"
  python3 "$SCR/book.py" >> "$LOGDIR/book-$(date +%F).log" 2>&1
  echo "$(date '+%F %T %Z') book.py finished" | tee -a "$LOGDIR/scheduler.log"
}

# Pre-open futures snapshot + futures gate file. Must never block or delay book.py / paper.py for long.
run_futures() {
  echo "$(date '+%F %T %Z') futures.py start (writes futures gate file)" | tee -a "$LOGDIR/scheduler.log"
  timeout 90 python3 "$SCR/futures.py" >> "$LOGDIR/futures-$(date +%F).log" 2>&1 || true
  echo "$(date '+%F %T %Z') futures.py done" | tee -a "$LOGDIR/scheduler.log"
}

# Europe/Rome HH:MM of an ET wall-clock time today.
et_to_rome() { date -d "TZ=\"America/New_York\" $(date +%F) $1" +%H:%M; }
FUT_HM=$(et_to_rome 09:15)
PAPER_HM=$(et_to_rome 09:20)
echo "$(date '+%F %T %Z') today: futures ${FUT_HM}, paper.py ${PAPER_HM} Europe/Rome" | tee -a "$LOGDIR/scheduler.log"

# If launched late, still start paper.py (after 9:36 ET it only logs late_start_skip) and run remaining book slots.
now_hm=$(date +%H:%M)
if [[ "$now_hm" < "22:35" ]]; then
  if [[ "$(date +%H:%M)" < "$FUT_HM" ]]; then
    wait_until "$FUT_HM"
  fi
  run_futures
  if [[ "$(date +%H:%M)" < "$PAPER_HM" ]]; then
    wait_until "$PAPER_HM"
  fi
  if [[ ! -f "$RUN/paper-$(date +%F).started" ]]; then
    echo "$(date '+%F %T %Z') starting paper.py (RV>=1.5)" | tee -a "$LOGDIR/scheduler.log"
    nohup python3 "$SCR/paper.py" >> "$LOGDIR/paper-$(date +%F).log" 2>&1 &
    echo $! > "$RUN/paper.pid"
    date +%F > "$RUN/paper-$(date +%F).started"
  fi
  # If we joined mid-session, run book once now so stops/marks catch up.
  if [[ "$(date +%H:%M)" > "15:20" ]]; then
    run_book
  fi
fi

for hm in 15:20 15:50 16:20 16:50 17:20 17:50 18:20 18:50 19:20 19:50 20:20 20:50 21:20 21:50 22:20 22:30; do
  now_hm=$(date +%H:%M)
  if [[ "$now_hm" > "$hm" ]]; then
    continue
  fi
  wait_until "$hm"
  run_book
done

echo "$(date '+%F %T %Z') session book runs done" | tee -a "$LOGDIR/scheduler.log"
python3 "$SCR/review.py" "$(date +%F)" | tee -a "$LOGDIR/review-$(date +%F).log" || true
"$RUN/commit-ledger.sh" || true
