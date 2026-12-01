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
# 3. It always removes its project, with its volumes and its images.
#
# No step calls a model, so the stack has no model provider. Each run has its
# own project name, ports and `sandbox` subnet, and it removes only its own
# project.
set -euo pipefail
cd "$(dirname "$0")/../.."

project="ctxpipe-compose-boot-$$"
work="$(mktemp -d)"
# The Compose file of the checkout with a `sandbox` subnet of this run. The
# file fixes 172.30.99.0/24 and the addresses in it, and two networks of a
# Docker host cannot share a subnet. The run takes the first 172.30.<n>.0/24
# (n from 100 to 254) that no network of the host uses. It starts at an
# offset from its pid, so that two runs that start at the same time usually
# take different subnets.
used=" $(docker network ls --quiet | xargs docker network inspect --format '{{range .IPAM.Config}}{{.Subnet}} {{end}}' | tr '\n' ' ') "
for i in $(seq 0 154); do
  n=$((100 + ($$ + i) % 155))
  case "$used" in *" 172.30.$n.0/24 "*) ;; *) break ;; esac
done
sed "s/172\.30\.99\./172.30.$n./g" docker-compose.yml >"$work/compose.yml"
port="$(node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close() })')"
base="http://127.0.0.1:$port"
# The UI and codesearch get a free port from Docker; only the backend's port
# must be known before the start, because it is AUTH_BASE_URL.
cat >"$work/env" <<ENV
AUTH_SECRET=$(node -p 'require("node:crypto").randomBytes(32).toString("hex")')
AUTH_BASE_URL=$base
CTXPIPE_BACKEND_HOST_PORT=$port
CTXPIPE_UI_HOST_PORT=0
CTXPIPE_CODESEARCH_HOST_PORT=0
ENV

# The relative paths of the file (build contexts, mounts, configs) resolve
# against the repo root.
compose() {
  docker compose --progress plain --project-name "$project" \
    --project-directory . --file "$work/compose.yml" --profile deploy \
    --env-file "$work/env" "$@"
}

finish() {
  status=$?
  if [ "$status" -ne 0 ]; then
    compose ps --all || true
    compose logs --no-color --tail 100 || true
  fi
  compose down --volumes --remove-orphans --rmi local || true
  rm -rf "$work"
  exit "$status"
}
trap finish EXIT
trap 'exit 1' INT TERM HUP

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
