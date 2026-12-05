#!/bin/sh
# The GitLab pull of OrgBench (CTX-1912): pull, closure, labels and visibility,
# then the freeze. Run it from apps/backend:
#
#   sh evals/bench/pull_gitlab.sh SCOPE DIR
#
# Each run of a step makes at most BUDGET requests and stops with exit 75
# (also when gitlab.com refused one request eight times). Then the loop waits
# five minutes and starts the steps again: each read is in the cache, so the
# pull continues where it stopped. After 40 runs the loop stops (an item that
# gitlab.com always refuses must not keep it alive). Any other exit code stops the loop, also the
# exit of a step that the time limit stopped (124) or that macOS stopped (137).
# The loop writes its pid to DIR/pull.pid and removes the file when it ends.
B=$(cd "$(dirname "$0")" && pwd)
SCOPE=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
DIR=$2
BUDGET=3000
cd "$DIR" || exit 1
echo $$ > pull.pid
trap 'rm -f pull.pid' EXIT
now() { TZ=Australia/Melbourne date '+%d %b %H:%M'; }
step() {  # step NAME: 0 done, 75 budget used, other: error
  timeout 4h python3 "$B/mine_gitlab.py" "$1" --scope "$SCOPE" --out . --budget $BUDGET --workers 4
}
for run in $(seq 40); do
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
  sleep 300
done
echo "stopped $(now): 40 runs"
exit 75
