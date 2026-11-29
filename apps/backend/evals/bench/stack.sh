#!/usr/bin/env bash
# The bench stack of OrgBench (CTX-1665): the stores of the CTX arm on this
# host, with the twin hydrated once, and the backend of a checkout on them.
# See README.md, "The bench stack".
#
#   stack.sh up [TWIN]                start the stores; hydrate TWIN (default: the twin of run.py) and
#                                     make the org key when they are not there yet
#   stack.sh status [TWIN]            exit 0 when the stack is up and serves TWIN; else 1, with the fix
#   stack.sh backend start CHECKOUT [--name NAME --port PORT]
#                                     start the backend of CHECKOUT on the stack (one for each name);
#                                     print {"mcpUrl", "telemetryEnv"} for run.py
#   stack.sh backend stop [--name NAME]
#                                     stop that backend
#   stack.sh checkout REF             print a checkout of the commit REF with its packages (a build
#                                     of a generation, run.py --candidate)
#   stack.sh down                     stop the backend and the stores; the volumes stay
#
# The keys come from the login keychain, and go only to the process that
# needs them: never into an argument, a log or a file of the repository.
set -euo pipefail

bench="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$bench/../../../.." && pwd)"
state="$HOME/.cache/ctxpipe-bench/stack"
port=3660
# The default twin of run.py (--twin), whose tasks the smoke tier runs.
default_twin=zulip-v2
# The environment of the spans of the backend in HyperDX (stack.yaml, the
# service otel); a named backend adds its name (`slot`).
telemetry_env=local-bench
# The provider allowlist of production (factory, hosted:app.modelProviderAllowlist):
# each model call of the stack goes only to these providers, as in `factory eval`.
allowlist=azure,amazon-bedrock,google-vertex,typesafe
# The spend cap of the hydrate of one twin, over all its attempts.
hydrate_cap_usd=6
db_owner=postgresql://ctxpipe:ctxpipe@127.0.0.1:5660
db_app=postgresql://ctxpipe_app:ctxpipe@127.0.0.1:5660
clickhouse=http://ctxpipe:ctxpipe@127.0.0.1:8660/ctxpipe

fail() {
  echo "stack.sh: $*" >&2
  exit 1
}

# A value of arms.json for the twin $1: `node -p` of the expression $2 over `t`.
twin_value() {
  node -p "const t = require('$bench/arms.json').twins['$1']; if (!t) throw new Error('no twin $1 in arms.json'); $2"
}

keychain() { security find-generic-password -s "$1" ${2:+-a "$2"} -w 2>/dev/null; }

compose() {
  ORGBENCH_STACK_GIT="$state/git" \
    ORGBENCH_OTLP_CLIENT_ID="${otlp_id:-unset}" ORGBENCH_OTLP_CLIENT_SECRET="${otlp_secret:-unset}" \
    docker compose -f "$bench/stack.yaml" --profile bench "$@"
}

psql_owner() { compose exec -T postgres psql -U ctxpipe -v ON_ERROR_STOP=1 -tA "$@"; }

model_key() {
  if [ -n "${MODEL_PROVIDER_API_KEY:-}" ]; then
    printf '%s' "$MODEL_PROVIDER_API_KEY"
  else
    keychain factory-model-provider ||
      fail "no model key: set MODEL_PROVIDER_API_KEY, or store the OpenRouter key of factory eval in the login keychain item factory-model-provider"
  fi
}

auth_secret() {
  if [ ! -s "$state/auth-secret" ]; then
    (umask 077 && openssl rand -hex 32 >"$state/auth-secret")
  fi
  cat "$state/auth-secret"
}

# Runs a command in the folder $1 with only PATH, HOME and the values before
# `--`: `backend_env [--pid-file FILE] DIR NAME=value... -- COMMAND...`, and
# writes the process id of the command to FILE. Builtins set the
# values, so that no key is in the argument list of a process. No .env file
# of a checkout reaches the command: bun runs with --no-env-file, which the
# loader of the backend follows too, and migrate.ts reads the .env.local of
# the working folder ($state).
backend_env() {
  local pid_file=""
  if [ "$1" = --pid-file ]; then
    pid_file="$2"
    shift 2
  fi
  (
    cd "$1"
    shift
    for name in $(compgen -e); do
      case "$name" in PATH | HOME) ;; *) unset "$name" 2>/dev/null || true ;; esac
    done
    while [ "$1" != -- ]; do
      export "$1"
      shift
    done
    shift
    # The id of this subshell, which exec gives to the command: the parent of
    # a shell that the substitution execs (bash 3.2 has no BASHPID).
    [ -z "$pid_file" ] || echo "$(exec sh -c 'echo "$PPID"')" >"$pid_file"
    exec "$@"
  )
}

# The state of the stack: `name=value` lines in $state/state.
state_get() { sed -n "s/^$1=//p" "$state/state" 2>/dev/null | tail -1; }
state_set() {
  touch "$state/state"
  grep -v "^$1=" "$state/state" >"$state/state.new" || true
  printf '%s=%s\n' "$1" "$2" >>"$state/state.new"
  mv "$state/state.new" "$state/state"
}

# The creation time of the Postgres volume: a new volume needs a new hydrate and a new key.
volume_id() { docker volume inspect ctxpipe-bench_postgres --format '{{.CreatedAt}}' 2>/dev/null || true; }

# The Access token telemetry-local of the collector, into otlp_id and
# otlp_secret, and into otlp_error the problem when otel.ctxpipe.dev does
# not take it: without the spans, each run of the CTX arm is invalid
# (record.py).
otlp_check() {
  otlp_error=""
  local fix="store the Access token telemetry-local (production Secrets Manager cloudflare/access/telemetry-local) once:
  security add-generic-password -U -s orgbench-telemetry-local -a client-id -w
  security add-generic-password -U -s orgbench-telemetry-local -a client-secret -w"
  otlp_id="${ORGBENCH_OTLP_CLIENT_ID:-$(keychain orgbench-telemetry-local client-id)}" || true
  otlp_secret="${ORGBENCH_OTLP_CLIENT_SECRET:-$(keychain orgbench-telemetry-local client-secret)}" || true
  if [ -z "$otlp_id" ] || [ -z "$otlp_secret" ]; then
    otlp_error="no OTLP token: $fix"
    return
  fi
  # The headers go to curl on a pipe, not as arguments.
  local code
  code="$(printf 'CF-Access-Client-Id: %s\nCF-Access-Client-Secret: %s\n' "$otlp_id" "$otlp_secret" |
    curl -s -o /dev/null -w '%{http_code}' -H @- -H 'Content-Type: application/json' \
      -d '{"resourceSpans":[]}' https://otel.ctxpipe.dev/v1/traces)" || true
  [ "$code" = 200 ] || otlp_error="otel.ctxpipe.dev refuses the OTLP token (HTTP $code): $fix"
}

migrate() {
  local checkout="$1" database="$2"
  shift 2
  backend_env "$state" DATABASE_URL="$db_owner/$database" DATABASE_APP_PASSWORD=ctxpipe "$@" -- \
    bun --no-env-file "$checkout/apps/backend/src/db/migrate.ts" >>"$state/migrate.log" 2>&1 ||
    fail "the migrations of $checkout failed on $database (log: $state/migrate.log)"
}

# The spend of the earlier attempts of the hydrate $1: the spend of each
# attempt (hydrate.json), or its full cap when it stopped with no record.
hydrate_spent() {
  local total=0 dir
  for dir in "$state"/hydrate/*/; do
    [ "$(cat "$dir/target" 2>/dev/null)" = "$1" ] || continue
    total="$(node -p "const f = require('fs'); $total + (f.existsSync('$dir/hydrate.json') ? JSON.parse(f.readFileSync('$dir/hydrate.json', 'utf8')).spentUsd : Number(f.readFileSync('$dir/cap', 'utf8')))")"
  done
  echo "$total"
}

hydrate() {
  local twin="$1" target="$2" source="$3" sha="$4" org="$5" workspace="$6" name="$7"
  local cap out
  cap="$(node -p "Math.floor(($hydrate_cap_usd - $(hydrate_spent "$target")) * 100) / 100")"
  node -e "process.exit($cap > 0 ? 0 : 1)" ||
    fail "the earlier attempts of this hydrate spent the cap of \$$hydrate_cap_usd (attempts in $state/hydrate, with target \"$target\"; an attempt with no hydrate.json counts as its cap). Check the spend of the model key before you remove an attempt."
  out="$state/hydrate/$twin-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "$out"
  printf '%s' "$target" >"$out/target"
  printf '%s' "$cap" >"$out/cap"
  : >"$state/migrate.log"
  migrate "$repo" ctxpipe CLICKHOUSE_URL="$clickhouse"
  echo "stack.sh: hydrate $source at $sha into $org/$workspace (cap \$$cap); log $out/hydrate.log" >&2
  compose --profile hydrate up --detach --wait falkordb >&2
  local started=$SECONDS status=0
  backend_env "$state" DATABASE_URL="$db_app/ctxpipe" CLICKHOUSE_URL="$clickhouse" \
    GRAPH_DB_URI=redis://127.0.0.1:6660 AUTH_SECRET="$(auth_secret)" \
    MODEL_PROVIDER=openrouter MODEL_PROVIDER_ALLOWLIST="$allowlist" MODEL_PROVIDER_API_KEY="$(model_key)" -- \
    bun --no-env-file "$bench/hydrate-twin.ts" --org "$org" --workspace "$workspace" \
    --url "http://127.0.0.1:9660/$name" --sha "$sha" --out "$out" --cap-usd "$cap" \
    >"$out/hydrate.log" 2>&1 || status=$?
  compose --profile hydrate rm --stop --force falkordb >&2
  [ "$status" = 0 ] || fail "the hydrate failed (exit $status): $out/hydrate.log"
  state_set hydrated "$target"
  echo "stack.sh: hydrated in $((SECONDS - started)) s; $(tr -d ' \n' <"$out/hydrate.json")" >&2
}

up() {
  local twin="${1:-$default_twin}"
  mkdir -p "$state/git"
  # The stores and the hydrate need no token; status fails until it is there.
  otlp_check
  [ -z "$otlp_error" ] || echo "stack.sh: $otlp_error" >&2
  local source sha org workspace name
  source="$(twin_value "$twin" t.context.repo)"
  sha="$(twin_value "$twin" t.workspaceSha)"
  org="$(twin_value "$twin" t.ctxOrg)"
  workspace="$(twin_value "$twin" t.ctxWorkspace)"
  name="${source##*/}.git"

  # The mirror of the context repo, read with the GitHub login of this host.
  if [ ! -d "$state/git/$name" ]; then
    git clone --quiet --mirror "https://github.com/$source.git" "$state/git/$name.tmp"
    mv "$state/git/$name.tmp" "$state/git/$name"
  fi
  git -C "$state/git/$name" cat-file -e "$sha^{commit}" 2>/dev/null ||
    git -C "$state/git/$name" fetch --quiet origin
  git -C "$state/git/$name" cat-file -e "$sha^{commit}" ||
    fail "$source has no commit $sha (workspaceSha of $twin in arms.json)"

  compose up --detach --build --wait postgres clickhouse git otel >&2

  # Only a hydrate migrates the hydrated database, with the checkout of this
  # script: a later `up` from a branch does not change it.
  local target="$twin $source $sha $(volume_id)"
  [ "$(state_get hydrated)" = "$target" ] ||
    hydrate "$twin" "$target" "$source" "$sha" "$org" "$workspace" "$name"

  # The org key of the CTX arm on this stack, in the login keychain item
  # orgbench-local-api-key. mint-key.ts writes it to a file of mode 0600,
  # and the keychain reads it from a pipe.
  if [ "$(state_get key)" != "$org $(volume_id)" ] || ! keychain orgbench-local-api-key "$USER" >/dev/null; then
    local file="$state/key-$org"
    rm -f "$file"
    backend_env "$state" DATABASE_URL="$db_app/ctxpipe" AUTH_SECRET="$(auth_secret)" AUTH_BASE_URL="http://host.docker.internal:$port" -- \
      bun --no-env-file "$bench/mint-key.ts" --org "org_${org//-/_}" --out "$file" >&2
    printf 'add-generic-password -U -s orgbench-local-api-key -a %s -w %s\n' "$USER" "$(cat "$file")" | security -i
    rm -f "$file"
    state_set key "$org $(volume_id)"
  fi
  status "$twin"
}

status() {
  local twin="${1:-$default_twin}" source sha org workspace served running
  source="$(twin_value "$twin" t.context.repo)"
  sha="$(twin_value "$twin" t.workspaceSha)"
  org="$(twin_value "$twin" t.ctxOrg)"
  workspace="$(twin_value "$twin" t.ctxWorkspace)"
  local fix="run: apps/backend/evals/bench/stack.sh up $twin"
  otlp_check
  [ -z "$otlp_error" ] || fail "$otlp_error"
  running="$(compose ps --status running --services 2>/dev/null | sort | tr '\n' ' ')"
  [ "$running" = "clickhouse git otel postgres " ] || fail "the bench stack is not up (running: ${running:-none}); $fix"
  [ "$(state_get hydrated)" = "$twin $source $sha $(volume_id)" ] || fail "the bench stack does not hold $twin at $sha; $fix"
  served="$(psql_owner -d ctxpipe -c "select last_sha from knowledge_state where workspace_id = 'ws_${org//-/_}_$workspace'")"
  [ "$served" = "$sha" ] || fail "the knowledge plane of the bench stack serves ${served:-nothing}, not $sha; $fix"
  { [ "$(state_get key)" = "$org $(volume_id)" ] && keychain orgbench-local-api-key "$USER" >/dev/null; } ||
    fail "no org key of $org for this stack in the keychain item orgbench-local-api-key; $fix"
  echo "stack.sh: up; $org/$workspace serves $sha on the knowledge plane; backend $(slot && backend_pid >/dev/null && echo "of $(state_get backend)" || echo "not running")"
}

# The slot of a backend: the options `--name NAME --port PORT` of a build of a
# generation (run.py), else the one backend of the smoke check. A named
# backend has its own port, pid file, log, copy of the hydrated database and
# environment of spans (local-bench-NAME), so that the builds of a generation
# run side by side on the same stores.
slot() {
  b_name="" b_port="$port"
  while [ $# -gt 0 ]; do
    case "$1" in
      --name) b_name="${2:-}" && shift 2 ;;
      --port) b_port="${2:-}" && shift 2 ;;
      *) fail "unknown option $1" ;;
    esac
  done
  [[ "$b_port" =~ ^[0-9]{4,5}$ ]] || fail "--port must be a port number: $b_port"
  if [ -n "$b_name" ]; then
    [[ "$b_name" =~ ^[a-z][a-z0-9]{0,15}$ ]] || fail "--name must be a lowercase letter and at most 15 lowercase letters or digits: $b_name"
    b_suffix="-$b_name" b_db="bench_run_$b_name" b_env="$telemetry_env-$b_name"
  else
    [ "$b_port" = "$port" ] || fail "--port needs --name"
    b_suffix="" b_db=bench_run b_env="$telemetry_env"
  fi
  b_pid_file="$state/backend$b_suffix.pid" b_log="$state/backend$b_suffix.log" b_mcp="http://host.docker.internal:$b_port/mcp"
}

backend_pid() {
  local pid
  pid="$(cat "$b_pid_file" 2>/dev/null)" && kill -0 "$pid" 2>/dev/null && echo "$pid"
}

# A detached worktree of this repository at the commit of the ref $1, with
# its packages, in ~/.cache/ctxpipe-bench/checkouts/<sha>: one for each
# commit, made once. Print its folder.
checkout() {
  local sha dir
  sha="$(git -C "$repo" rev-parse --verify --quiet "${1:?stack.sh checkout REF}^{commit}")" ||
    fail "no commit $1 in $repo: fetch it first"
  dir="$HOME/.cache/ctxpipe-bench/checkouts/$sha"
  if [ ! -e "$dir.ready" ]; then
    [ -d "$dir" ] || git -C "$repo" worktree add --detach --quiet "$dir" "$sha" >&2
    (cd "$dir" && pnpm install --frozen-lockfile >&2) || fail "pnpm install failed in $dir"
    touch "$dir.ready"
  fi
  echo "$dir"
}

backend_start() {
  local checkout
  checkout="$(cd "${1:?stack.sh backend start CHECKOUT}" && pwd)"
  [ -d "$checkout/apps/backend/node_modules" ] || fail "$checkout has no node_modules: run pnpm install there"
  mkdir -p "$state"
  # One backend at a time: the lock is the pid file, made with noclobber.
  if ! (set -o noclobber && echo "$$" >"$b_pid_file") 2>/dev/null; then
    backend_pid >/dev/null && fail "the backend of $(state_get "backend$b_suffix") runs; stop it first (stack.sh backend stop${b_name:+ --name $b_name})"
    rm -f "$b_pid_file"
    (set -o noclobber && echo "$$" >"$b_pid_file") 2>/dev/null || fail "another backend starts now"
  fi
  trap 'rm -f "$b_pid_file"' EXIT
  # A server that this script did not start must not answer for the checkout.
  ! curl -s -o /dev/null "http://127.0.0.1:$b_port/.status" ||
    fail "a server that this script did not start listens on port $b_port; stop it first"
  otlp_id=unset otlp_secret=unset
  # Each backend reads a fresh copy of the hydrated database, with the
  # migrations of its checkout: a migration of a branch never reaches the
  # copy of the next one.
  psql_owner -d postgres -c "drop database if exists $b_db with (force)" -c "create database $b_db template ctxpipe" >/dev/null
  : >"$state/migrate.log"
  migrate "$checkout" "$b_db"
  : >"$b_log"
  # Loopback only: the MCP proxy of a trial reaches it as host.docker.internal,
  # and no other host reaches a backend that holds the model key.
  backend_env --pid-file "$b_pid_file" "$checkout/apps/backend" PORT="$b_port" LISTEN_HOST=127.0.0.1 \
    DATABASE_URL="$db_app/$b_db" CLICKHOUSE_URL="$clickhouse" AUTH_SECRET="$(auth_secret)" \
    AUTH_BASE_URL="http://host.docker.internal:$b_port" \
    MODEL_PROVIDER=openrouter MODEL_PROVIDER_ALLOWLIST="$allowlist" MODEL_PROVIDER_API_KEY="$(model_key)" \
    OTEL_SERVICE_NAME=backend OTEL_RESOURCE_ATTRIBUTES="deployment.environment=$b_env" \
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4360/v1/traces \
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://127.0.0.1:4360/v1/logs -- \
    nohup bun --no-env-file src/server.ts >>"$b_log" 2>&1 &
  # backend_env replaces the id of this script in the pid file with the id of
  # the server.
  local pid=""
  for _ in $(seq 1 50); do
    pid="$(cat "$b_pid_file")"
    [ -z "$pid" ] || [ "$pid" = "$$" ] || break
    sleep 0.1
  done
  [ -n "$pid" ] && [ "$pid" != "$$" ] || fail "the backend of $checkout did not start: $b_log"
  trap - EXIT
  state_set "backend$b_suffix" "$checkout"
  for _ in $(seq 1 90); do
    kill -0 "$pid" 2>/dev/null || break
    if curl -s -o /dev/null "http://127.0.0.1:$b_port/.status"; then
      echo "stack.sh: the backend of $checkout serves $b_mcp (spans: $b_env); log $b_log" >&2
      # For a caller (scripts/checks/evals.mjs, run.py): the MCP and the environment of its spans.
      printf '{"mcpUrl":"%s","telemetryEnv":"%s"}\n' "$b_mcp" "$b_env"
      return 0
    fi
    sleep 1
  done
  backend_stop
  fail "the backend of $checkout did not start: $b_log"
}

# The server flushes its telemetry on SIGTERM and does not exit by itself,
# so it gets SIGKILL after 10 seconds.
backend_stop() {
  local pid
  if pid="$(backend_pid)"; then
    kill "$pid"
    for _ in $(seq 1 20); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.5
    done
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -f "$b_pid_file"
}

case "${1:-}" in
  up) up "${2:-}" ;;
  status) status "${2:-}" ;;
  backend)
    case "${2:-}" in
      start)
        checkout_dir="${3:-}"
        shift 3 || true
        slot "$@"
        backend_start "$checkout_dir"
        ;;
      stop)
        shift 2
        slot "$@"
        backend_stop
        ;;
      *) fail "usage: stack.sh backend start CHECKOUT [--name NAME --port PORT] | stack.sh backend stop [--name NAME]" ;;
    esac
    ;;
  checkout) checkout "${2:-}" ;;
  down)
    # Each backend: the one of the smoke check and each build of a generation.
    for file in "$state"/backend*.pid; do
      [ -e "$file" ] || continue
      b_pid_file="$file"
      backend_stop
    done
    otlp_id=unset otlp_secret=unset
    compose --profile hydrate down >&2
    ;;
  *) fail "usage: stack.sh up|status [TWIN] | backend start CHECKOUT [--name NAME --port PORT] | backend stop [--name NAME] | checkout REF | down" ;;
esac
