#!/usr/bin/env bash
# The boot test of the Compose `deploy` profile (CTX-1745): the check
# `build:compose-boot:docker-compose.yml` (scripts/checks/projects.mjs).
#
# 1. It builds the images of the checkout and starts the whole profile in a
#    Compose project of its own. `up --wait` returns when each service is
#    healthy or done. The backend, the worker and codesearch start only after
#    migrate exited 0.
# 2. It makes a user, an organization and an API key, then runs
#    validateTarget: the status, the UI, the OAuth metadata, the MCP
#    challenge, the OpenAPI spec and an MCP read (list_workspaces).
# 3. It always removes the project, with its volumes and its images.
#
# No step calls a model, so the stack has no model provider. The `sandbox`
# network has a fixed subnet, so only one deploy stack can run on a Docker
# host: a second run waits for the lock of the first. Another deploy stack on
# the host (`pnpm start`) makes `up` fail with "Pool overlaps".
set -euo pipefail
cd "$(dirname "$0")/../.."

project=ctxpipe-compose-boot
lock="/tmp/$project.lock"
until mkdir "$lock" 2>/dev/null; do
  owner="$(cat "$lock/pid" 2>/dev/null || true)"
  if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then
    # The lock of a run that is gone.
    rm -rf "$lock"
  elif [ "$SECONDS" -gt 600 ]; then
    echo "compose-boot: run ${owner:-?} has held $lock for 10 minutes" >&2
    exit 1
  else
    sleep 5
  fi
done
echo "$$" >"$lock/pid"

work="$(mktemp -d)"
port="$(node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close() })')"
base="http://127.0.0.1:$port"
# The UI and codesearch get a free port from Docker; only the backend's port
# must be known before the start, because it is AUTH_BASE_URL.
cat >"$work/env" <<EOF
AUTH_SECRET=$(node -p 'require("node:crypto").randomBytes(32).toString("hex")')
AUTH_BASE_URL=$base
CTXPIPE_BACKEND_HOST_PORT=$port
CTXPIPE_UI_HOST_PORT=0
CTXPIPE_CODESEARCH_HOST_PORT=0
EOF

compose() {
  docker compose --progress plain --project-name "$project" --profile deploy \
    --env-file "$work/env" "$@"
}

finish() {
  status=$?
  if [ "$status" -ne 0 ]; then
    compose ps --all || true
    compose logs --no-color --tail 100 || true
  fi
  compose down --volumes --remove-orphans --rmi local || true
  rm -rf "$work" "$lock"
  exit "$status"
}
trap finish EXIT
trap 'exit 1' INT TERM HUP

# The stack of a run that was killed.
compose down --volumes --remove-orphans --rmi local
compose up --build --wait --wait-timeout 300

post() {
  curl --silent --show-error --fail-with-body \
    --cookie "$work/cookies" --cookie-jar "$work/cookies" \
    --header "origin: $base" --header "content-type: application/json" "$@"
}
auth="$base/.auth/api/v1/auth"
post --data '{"name":"Compose boot","email":"compose-boot@example.com","password":"compose-boot-password"}' \
  "$auth/sign-up/email" >/dev/null
org="$(post --data '{"name":"Compose boot","slug":"compose-boot"}' \
  "$auth/organization/create" | jq -er .id)"
key="$(post --header "x-ctxpipe-api-key-organizations: $org" \
  --data '{"name":"compose-boot"}' "$auth/api-key/create" | jq -er .key)"
VALIDATE_API_KEY="$key" bun run apps/backend/src/scripts/validateTarget.ts "$base"
