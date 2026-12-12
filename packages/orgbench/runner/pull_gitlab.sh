#!/bin/sh
# The GitLab pull of OrgBench (CTX-1912): pull, closure, labels, visibility and
# confidential, then the freeze. Run it from the repository root:
#
#   sh packages/orgbench/runner/pull_gitlab.sh SCOPE DIR PIDFILE
#
# Without a token, gitlab.com allows 60 requests an hour for each IP, in a
# window that ends on the hour. Each run makes at most BUDGET requests; a step
# stops with exit 75 when the budget is used or when a 429 asks to wait. Then
# the loop waits until two minutes after the next hour and starts the steps
# again: each read is in the cache, so the pull continues where it stopped.
# After MAX_RUNS runs the loop stops (an item that gitlab.com always refuses
# must not keep it alive). Any other exit code stops the loop, also the exit of
# a step that the time limit stopped (124) or that macOS stopped (137).
#
# Each step has a time limit of 50 minutes (`timeout` or `gtimeout` of coreutils).
# The loop writes its pid to PIDFILE and removes the file when it ends.
# PIDFILE must be in a .lead/ folder (the hand-over folder of the agent, for
# example <worktree>/.lead/pull.pid), so that the next agent finds the pid. Stop the loop with
# `kill $(cat PIDFILE)`: it stops its running step too.
BENCH_DIR=$(cd "$(dirname "$0")" && pwd)
SCOPE=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
DIR=$2
case "$3" in
  */.lead/* | .lead/*) PIDFILE=$3 ;;
  *) echo "usage: pull_gitlab.sh SCOPE DIR PIDFILE, with PIDFILE in a .lead/ folder"; exit 1 ;;
esac
PIDFILE=$(cd "$(dirname "$PIDFILE")" && pwd)/$(basename "$PIDFILE")
BUDGET=55
MAX_RUNS=72
LIMIT=$(command -v timeout || command -v gtimeout) || { echo "pull_gitlab.sh needs timeout or gtimeout (coreutils)"; exit 1; }
cd "$DIR" || exit 1
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2> /dev/null; then
  echo "a pull runs already: pid $(cat "$PIDFILE")"
  exit 1
fi
mkdir -p notes
echo $$ > "$PIDFILE"
child=
trap 'rm -f "$PIDFILE"' EXIT
trap '[ -n "$child" ] && kill $child 2> /dev/null; exit 143' TERM INT
now() { TZ=Australia/Melbourne date '+%d %b %H:%M'; }
run() {  # run COMMAND...: in the background, so that the TERM trap can stop it
  "$@" &
  child=$!
  wait $child
  rc=$?
  child=
  return $rc
}
step() {  # step NAME: 0 done, 75 try later, other: error
  run "$LIMIT" 50m python3 "$BENCH_DIR/mine_gitlab.py" "$1" --scope "$SCOPE" --out . --budget $BUDGET --workers 4
}
for n in $(seq $MAX_RUNS); do
  echo "run $n $(now)"
  rc=0
  for name in pull closure labels visibility confidential; do
    step $name || { rc=$?; break; }
  done
  if [ $rc -eq 0 ]; then
    run "$LIMIT" 50m python3 "$BENCH_DIR/mine_gitlab.py" freeze --scope "$SCOPE" --out . > notes/freeze-report.json
    rc=$?
    echo "freeze $(now): rc=$rc"
    exit $rc
  fi
  if [ $rc -ne 75 ]; then
    echo "stopped $(now): step $name rc=$rc"
    exit $rc
  fi
  t=$(date -u +%s)
  run sleep $(((t / 3600 + 1) * 3600 + 120 - t))
done
echo "stopped $(now): $MAX_RUNS runs"
exit 75
