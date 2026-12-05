#!/bin/sh
# The GitLab pull of OrgBench (CTX-1912): pull, closure, labels and visibility,
# then the freeze. Run it from apps/backend:
#
#   sh evals/bench/pull_gitlab.sh SCOPE DIR
#
# Without a token, gitlab.com allows 60 requests an hour for each IP, in a
# window that ends on the hour. Each run makes at most BUDGET requests; a step
# stops with exit 75 when the budget is used, when a 429 asks to wait, or when
# gitlab.com refused one request eight times. Then the loop waits until two
# minutes after the next hour and starts the steps again: each read is in the
# cache, so the pull continues where it stopped. After MAX_RUNS runs the loop
# stops (an item that gitlab.com always refuses must not keep it alive). Any
# other exit code stops the loop, also the exit of a step that the time limit
# stopped (124) or that macOS stopped (137).
# The loop writes its pid to DIR/pull.pid and removes the file when it ends.
B=$(cd "$(dirname "$0")" && pwd)
SCOPE=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
DIR=$2
BUDGET=55
MAX_RUNS=72
cd "$DIR" || exit 1
echo $$ > pull.pid
trap 'rm -f pull.pid' EXIT
now() { TZ=Australia/Melbourne date '+%d %b %H:%M'; }
step() {  # step NAME: 0 done, 75 budget used, other: error
  timeout 50m python3 "$B/mine_gitlab.py" "$1" --scope "$SCOPE" --out . --budget $BUDGET --workers 4
}
for run in $(seq $MAX_RUNS); do
  echo "run $run $(now)"
  rc=0
  for name in pull closure labels visibility; do
    step $name || { rc=$?; break; }
  done
  if [ $rc -eq 0 ]; then
    python3 "$B/mine_gitlab.py" freeze --scope "$SCOPE" --out . > notes/freeze-report.json
    echo "frozen $(now) rc=$?"
    exit 0
  fi
  if [ $rc -ne 75 ]; then
    echo "stopped $(now): step $name rc=$rc"
    exit $rc
  fi
  t=$(date -u +%s)
  sleep $(( (t / 3600 + 1) * 3600 + 120 - t ))
done
echo "stopped $(now): $MAX_RUNS runs"
exit 75
