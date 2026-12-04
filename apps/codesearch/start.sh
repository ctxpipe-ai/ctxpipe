#!/bin/sh
set -e

# Cold durable shards (zoekt-index writes here). Hot is a sibling directory of
# symlinks only — same derivation as apps/codesearch/src/config/paths.ts
# (no separate env var for hot).
ZOEKT_INDEX="${ZOEKT_INDEX_DIR:-/data/zoekt-index}"
ZOEKT_HOT="$(dirname "$ZOEKT_INDEX")/zoekt-hot"
# codesearch writes `started` here when its start steps under the volume lock
# have ended: the layout reset and the purge of the hot folder. Only root can
# write in this folder (`START_DONE_PATH` in src/config/paths.ts).
RUN_DIR=/run/codesearch

mkdir -p "$ZOEKT_INDEX" "$ZOEKT_HOT"
rm -rf "$RUN_DIR"
mkdir -m 700 -p "$RUN_DIR"

ZOEKT_PID=""
# Railway stops the container with SIGTERM. The shell is PID 1 here, so forward
# the signal and wait for bun to run shutdownOtel before exiting.
shutdown() {
  echo "Shutting down..."
  [ -n "$ZOEKT_PID" ] && kill -TERM "$ZOEKT_PID" 2>/dev/null || true
  kill -TERM "$BUN_PID" 2>/dev/null || true
  wait "$BUN_PID" 2>/dev/null || true
  exit 0
}
trap shutdown TERM INT

echo "Starting codesearch API on :${PORT:-3001}"
bun run /app/apps/codesearch/src/server.ts &
BUN_PID=$!

# zoekt-webserver starts only after the start steps: before them, the hot
# folder can hold shards that an earlier writer left, and it would serve them.
until [ -e "$RUN_DIR/started" ]; do
  if ! kill -0 "$BUN_PID" 2>/dev/null; then
    set +e
    wait "$BUN_PID"
    exit $?
  fi
  sleep 0.2
done

echo "Starting zoekt-webserver on :6070 (hot index: $ZOEKT_HOT, cold: $ZOEKT_INDEX)"
zoekt-webserver -index "$ZOEKT_HOT" -rpc -listen :6070 &
ZOEKT_PID=$!

set +e
wait "$BUN_PID"
STATUS=$?
kill -TERM "$ZOEKT_PID" 2>/dev/null || true
exit "$STATUS"
