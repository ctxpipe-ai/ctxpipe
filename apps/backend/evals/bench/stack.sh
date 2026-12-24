#!/usr/bin/env bash
# The bench stack of OrgBench (CTX-1665): the stores of the CTX arm on this
# host, with the twin hydrated and its repositories indexed once, and the
# backend of a checkout on them. See packages/orgbench/RUNNER.md, "The bench stack".
#
#   stack.sh up [TWIN] [--reindex]    start the stores; hydrate TWIN (default: the twin of run.py), index
#                                     its repositories and make the org key when they are not there yet;
#                                     --reindex also indexes again each repository with an incomplete
#                                     SCIP index
#   stack.sh status [TWIN]            exit 0 when the stack is up and serves TWIN; else 1, with the fix
#   stack.sh backend start CHECKOUT [--name NAME --port PORT] [--twin TWIN]
#                                     start the backend of CHECKOUT on the stack (one for each name),
#                                     on the knowledge plane of its projection (hydrate it when it is
#                                     not there yet); print {"mcpUrl", "telemetryEnv", "plane"} for run.py
#   stack.sh plane CHECKOUT [VERSION] print the knowledge plane of the projection of CHECKOUT
#   stack.sh backend stop [--name NAME]
#                                     stop that backend
#   stack.sh checkout REF             print a checkout of the commit REF with its packages (a build
#                                     of a generation, run.py --candidate)
#   stack.sh key TWIN                 print the org key of TWIN (CTXPIPE_API_KEY of run.py)
#   stack.sh spent TWIN               print the spend in USD of each hydrate of TWIN
#   stack.sh ingested TWIN            print `all` when the stack holds TWIN for the projection of this
#                                     checkout, else the spend in USD of the attempts on its volumes
#   stack.sh down                     stop the backend and the stores; the volumes stay
#
# The keys come from the login keychain, or on a host with no keychain (Linux)
# from files of mode 0600 in ~/.config/orgbench. They go only to the process that
# needs them: never into an argument, a log or a file of the repository.
set -euo pipefail

bench="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$bench/../../../.." && pwd)"
runner="$repo/packages/orgbench/runner"
state="$HOME/.cache/ctxpipe-bench/stack"
port=3660
# The default twin of run.py (--twin), whose tasks the smoke tier runs.
default_twin=zulip-v2
# The environment of the spans of the backend: record.py reads that
# environment from the span files of the stack ($state/otel, stack.yaml, the
# service otel). A named backend adds its name (`slot`).
telemetry_env=local-bench
codesearch=http://127.0.0.1:7660
# The provider allowlist of production (factory, hosted:app.modelProviderAllowlist):
# each model call of the stack goes only to these providers, as in `factory eval`.
allowlist=azure,amazon-bedrock,google-vertex,typesafe
# The spend cap of the hydrate of one twin, over all its attempts.
hydrate_cap_usd=6
# The cap of the hydrate of this call only (--cap-usd), in place of the cap over all attempts.
call_cap_usd=""
db_owner=postgresql://ctxpipe:ctxpipe@127.0.0.1:5660
db_app=postgresql://ctxpipe_app:ctxpipe@127.0.0.1:5660
clickhouse_server=http://ctxpipe:ctxpipe@127.0.0.1:8660
clickhouse="$clickhouse_server/ctxpipe"

fail() {
  echo "stack.sh: $*" >&2
  exit 1
}

# A value of the twin $1: `node -p` of the expression $2 over `t`. The twin is
# of arms.json, else of the folder of a user org (org.py).
twin_value() {
  node -p "const t = require('$runner/arms.json').twins['$1'] ?? require('$HOME/.cache/ctxpipe-bench/orgs/$1/twin.json'); $2"
}

# The commit of the context repo that the stack serves for the twin $1. The
# mirror that `orgbench ingest` makes from the published data has only the
# commit `publicSha`. Each other mirror has the commit `workspaceSha`.
twin_sha() {
  local source public
  source="$(twin_value "$1" t.context.repo)"
  public="$(twin_value "$1" "t.context.publicSha || ''")"
  if [ -n "$public" ] && git -C "$state/git/${source##*/}.git" cat-file -e "$public^{commit}" 2>/dev/null; then
    echo "$public"
  else
    twin_value "$1" t.workspaceSha
  fi
}

# The key files of a host with no keychain.
key_files="$HOME/.config/orgbench"
keychain() {
  if command -v security >/dev/null; then
    security find-generic-password -s "$1" ${2:+-a "$2"} -w 2>/dev/null
  else
    cat "$key_files/$1" 2>/dev/null
  fi
}
# Keep the key of the file $2 as the item $1, and remove the file.
keep_key() {
  if command -v security >/dev/null; then
    printf 'add-generic-password -U -s %s -a %s -w %s\n' "$1" "$USER" "$(cat "$2")" | security -i
    rm -f "$2"
  else
    (umask 077 && mkdir -p "$key_files")
    mv "$2" "$key_files/$1"
  fi
}

# Where the twin $1 lives on the stack. The org of the default twin keeps the
# databases `ctxpipe`, the codesearch, the state keys and the keychain item
# of the stack before CTX-1911. Each other org (`<org>` is `ctxOrg` less
# `orgbench-`) has its own Postgres and ClickHouse database (`twin_<org>`),
# planes (`plane_<org>_<id>`), codesearch (the Compose project
# `ctxpipe-bench-<org>` on the port `codesearchPort` of its twin), state keys
# with the suffix `_<ctxOrg>` and keychain items
# (`orgbench-local-api-key-<ctxOrg>`, `orgbench-local-user-key-<ctxOrg>-N`),
# so that it does not touch the default twin. t_own is 1 for a twin of another org.
twin_place() {
  local org slug
  org="$(twin_value "$1" t.ctxOrg)"
  if [ "$org" = "$(twin_value "$default_twin" t.ctxOrg)" ]; then
    t_own="" t_db=ctxpipe t_sfx="" t_keyitem=orgbench-local-api-key t_userkey=orgbench-local-user-key- t_plane=plane_
    t_project=ctxpipe-bench t_codesearch="$codesearch"
  else
    slug="$(echo "${org#orgbench-}" | tr -c 'a-z0-9\n' _)"
    t_own=1 t_db="twin_$slug" t_sfx="_$org" t_keyitem="orgbench-local-api-key-$org" t_userkey="orgbench-local-user-key-$org-" t_plane="plane_${slug}_"
    t_project="ctxpipe-bench-$slug" t_cs_port="$(twin_value "$1" t.codesearchPort)"
    t_cs_image="$(twin_value "$1" "t.codesearchImage || 'ctxpipe-bench-codesearch'")"
    t_codesearch="http://127.0.0.1:$t_cs_port"
  fi
  t_ch="$clickhouse_server/$t_db"
}

# The Compose project of the codesearch of a twin of another org
# (twin_place): the service codesearch-twin of stack.yaml.
twin_compose() {
  stack_compose ORGBENCH_TWIN_DB="$t_db" ORGBENCH_TWIN_CODESEARCH_PORT="$t_cs_port" ORGBENCH_TWIN_CODESEARCH_IMAGE="$t_cs_image" \
    -- -p "$t_project" --profile twin "$@"
}

# The project name is explicit, and Compose gets no other value of the
# environment: a COMPOSE_PROJECT_NAME or a value of the root services (for
# example POSTGRES_PASSWORD of host dev), also from an .env file, must not
# change the stack.
compose() { stack_compose -- -p ctxpipe-bench --profile bench "$@"; }

# Runs `docker compose` on stack.yaml with only the values of the stack and
# the values before `--`: `stack_compose NAME=value... -- ARGS...`.
stack_compose() {
  local values=()
  while [ "$1" != "--" ]; do
    values+=("$1")
    shift
  done
  shift
  env -i PATH="$PATH" HOME="$HOME" ${DOCKER_HOST:+DOCKER_HOST="$DOCKER_HOST"} ${DOCKER_CONTEXT:+DOCKER_CONTEXT="$DOCKER_CONTEXT"} \
    ORGBENCH_USER="$(id -u):$(id -g)" ORGBENCH_STACK_GIT="$state/git" ORGBENCH_STACK_OTEL="$state/otel" ORGBENCH_AUTH_SECRET="$(auth_secret)" ORGBENCH_CODESEARCH_DATA_TOKEN="$(data_token)" \
    ${values[@]+"${values[@]}"} docker compose --env-file /dev/null -f "$bench/stack.yaml" "$@"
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

# A random value of the stack in the state file $1, of $2 random bytes as
# hex: made once with mode 0600, then read again.
state_secret() {
  if [ ! -s "$state/$1" ]; then
    mkdir -p "$state"
    (umask 077 && openssl rand -hex "$2" >"$state/$1")
  fi
  cat "$state/$1"
}

auth_secret() { state_secret auth-secret 32; }

# The CODESEARCH_DATA_TOKEN of the codesearch services of the stack (ADR-079):
# one random hex value for each host, made once. A codesearch of the sandbox
# release refuses to start without it, and a new value empties its data.
data_token() { state_secret codesearch-data-token 16; }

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

# The creation time of a volume of the stack.
volume() { docker volume inspect "${2:-ctxpipe-bench}_$1" --format '{{.CreatedAt}}' 2>/dev/null || true; }
# The Postgres volume: a new volume needs a new key.
volume_id() { volume postgres; }
# The volumes of the hydrate (Postgres and the knowledge plane in ClickHouse),
# and of the code index (the published rows in Postgres, the Zoekt shards,
# and the checkouts with the SCIP files of codesearch). A new volume needs a
# new hydrate or a new index.
hydrate_volumes() { echo "$(volume postgres) $(volume clickhouse)"; }
# The codesearch of a twin of another org has one data volume (stack.yaml).
index_volumes() {
  if [ -n "$t_own" ]; then
    echo "$(volume postgres) $(volume codesearch-data "$t_project")"
  else
    echo "$(volume postgres) $(volume zoekt-index "$t_project") $(volume repo-cache "$t_project")"
  fi
}

# Migrate the database $2 with the checkout $1. The log is new at each
# migration: $state/migrate-<database>.log.
migrate() {
  local checkout="$1" database="$2" log="$state/migrate-$2.log"
  shift 2
  backend_env "$state" DATABASE_URL="$db_owner/$database" DATABASE_APP_PASSWORD=ctxpipe "$@" -- \
    bun --no-env-file "$checkout/apps/backend/src/db/migrate.ts" >"$log" 2>&1 ||
    fail "the migrations of $checkout failed on $database (log: $log)"
}

# The spend of the earlier attempts of the hydrate of $1 (the twin, its
# context repo and SHA), on each volume: the spend of each
# attempt (hydrate.json), or its full cap when it stopped with no record.
hydrate_spent() {
  local total=0 dir
  for dir in "$state"/hydrate/*/; do
    # The twin, its context repo and SHA: a new volume does not reset the cap.
    case "$(cat "$dir/target" 2>/dev/null)" in "$1 "* | "$1@"*) ;; *) continue ;; esac
    total="$(node -p "const f = require('fs'); $total + (f.existsSync('$dir/hydrate.json') ? JSON.parse(f.readFileSync('$dir/hydrate.json', 'utf8')).spentUsd : Number(f.readFileSync('$dir/cap', 'utf8')))")"
  done
  echo "$total"
}

# The target of a hydrate, as the state records it: the label $1 (the twin,
# or `TWIN@PLANE` for the plane of a build), the context repo and SHA of the
# twin $2, and the volumes.
hydrate_target() {
  echo "$1 $(twin_value "$2" t.context.repo) $(twin_sha "$2") $(hydrate_volumes)"
}

# What the stack holds of the twin $1 for the projection of this checkout:
# `all`, else the spend of the attempts that did not end. `up` hydrates the
# twin, and `backend start` hydrates the plane of another projection.
ingested() {
  local twin="$1" label="$1" key plane
  twin_place "$twin"
  key="hydrated$t_sfx"
  if [ "$(state_get "$key")" = "$(hydrate_target "$twin" "$twin")" ]; then
    plane="$(plane_id "$repo")"
    [ "$plane" = "$(base_plane)" ] || label="$twin@$plane" key="$t_plane$plane"
  fi
  if [ "$(state_get "$key")" = "$(hydrate_target "$label" "$twin")" ]; then
    echo all
  else
    # A new volume holds nothing of the earlier attempts.
    hydrate_spent "$label $(twin_value "$twin" t.context.repo) $(twin_sha "$twin") $(volume postgres)"
  fi
}

# Hydrate the twin $3 into the Postgres database $5 and the ClickHouse
# database of the URL $6, with the code of the checkout $4, and record the
# target (label $2) in the state key $1. The caller migrates the database
# first.
hydrate() {
  local key="$1" label="$2" twin="$3" checkout="$4" database="$5" ch="$6"
  local source sha org workspace name target cap out
  source="$(twin_value "$twin" t.context.repo)"
  sha="$(twin_sha "$twin")"
  org="$(twin_value "$twin" t.ctxOrg)"
  workspace="$(twin_value "$twin" t.ctxWorkspace)"
  name="${source##*/}.git"
  target="$(hydrate_target "$label" "$twin")"
  # Each plane has its own cap: the label is in the target of each attempt.
  cap="${call_cap_usd:-$(node -p "Math.floor(($hydrate_cap_usd - $(hydrate_spent "$label $source $sha")) * 100) / 100")}"
  node -e "process.exit($cap > 0 ? 0 : 1)" ||
    fail "the earlier attempts of this hydrate spent the cap of \$$hydrate_cap_usd (attempts in $state/hydrate, with target \"$target\"; an attempt with no hydrate.json counts as its cap). Check the spend of the model key before you remove an attempt."
  # A new folder for each attempt (mktemp), so that no attempt writes over
  # the spend record of another.
  mkdir -p "$state/hydrate"
  out="$(mktemp -d "$state/hydrate/$label-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")"
  printf '%s' "$target" >"$out/target"
  printf '%s' "$cap" >"$out/cap"
  # The hydrate runs the projection of the checkout. A build that is older
  # than the bench stack has no script of its own: it gets the script of
  # this checkout, which calls the hydrate of the code of the build.
  local script="$checkout/apps/backend/evals/bench/hydrate-twin.ts"
  [ -e "$script" ] || cp "$bench/hydrate-twin.ts" "$script"
  echo "stack.sh: hydrate $source at $sha into $org/$workspace of $database (cap \$$cap); log $out/hydrate.log" >&2
  local started=$SECONDS status=0
  backend_env "$state" DATABASE_URL="$db_app/$database" CLICKHOUSE_URL="$ch" \
    AUTH_SECRET="$(auth_secret)" \
    MODEL_PROVIDER=openrouter MODEL_PROVIDER_ALLOWLIST="$allowlist" MODEL_PROVIDER_API_KEY="$(model_key)" -- \
    bun --no-env-file "$script" --org "$org" --workspace "$workspace" \
    --url "http://127.0.0.1:9660/$name" --sha "$sha" --out "$out" --cap-usd "$cap" \
    >"$out/hydrate.log" 2>&1 || status=$?
  [ "$status" != 3 ] ||
    fail "the spend cap of \$$cap stopped the hydrate, and no service failed (an HTTP 503 in $out/hydrate.log is the stop of the cap). What it stored stays: run the same command again with a higher cap, and it continues. All attempts together spent \$$(hydrate_spent "$label $source $sha")."
  [ "$status" = 0 ] || fail "the hydrate failed (exit $status): $out/hydrate.log"
  state_set "$key" "$target"
  echo "stack.sh: hydrated in $((SECONDS - started)) s; $(tr -d ' \n' <"$out/hydrate.json")" >&2
}

# The projection version of the code of the checkout $1 at the commit $2.
code_version() {
  git -C "$1" show "$2:apps/backend/src/knowledge-plane/change-set.ts" 2>/dev/null |
    sed -n 's/^export const KNOWLEDGE_PROJECTION_CODE_VERSION = \([0-9][0-9]*\).*/\1/p'
}

# The knowledge plane of the projection of the checkout $1, as
# `VERSION_COMMIT`: the projection version of its code
# (KNOWLEDGE_PROJECTION_CODE_VERSION) and the first 9 characters of the last
# commit of its history that set that version. The number alone is not
# enough: two branches can raise the version to the same number for two
# different changes. With $2: the commit of the history of $1 that set the
# version $2 (the plane of a stack hydrated before the record `plane`). When
# no commit sets it (a merge did), the head commit of $1 stands for it.
plane_id() {
  local dir="$1" version="${2:-}" commit
  [ -n "$version" ] || version="$(code_version "$dir" HEAD)"
  [ -n "$version" ] || fail "$dir has no KNOWLEDGE_PROJECTION_CODE_VERSION"
  for commit in $(git -C "$dir" log --format=%H -G '^export const KNOWLEDGE_PROJECTION_CODE_VERSION = ' HEAD -- apps/backend/src/knowledge-plane/change-set.ts); do
    if [ "$(code_version "$dir" "$commit")" = "$version" ]; then
      echo "${version}_$(echo "$commit" | cut -c1-9)"
      return 0
    fi
  done
  echo "${version}_$(git -C "$dir" rev-parse HEAD | cut -c1-9)"
}

# The plane of the hydrated database `ctxpipe`: the record of its hydrate,
# else (a stack hydrated before the record) the projection version that its
# Workspace has, with the commit of this checkout that set it.
base_plane() {
  local recorded twin org workspace version
  recorded="$(state_get "plane$t_sfx")"
  if [ -n "$recorded" ]; then
    echo "$recorded"
    return 0
  fi
  [ -z "$t_own" ] || fail "the bench stack holds no twin of $t_db; run: apps/backend/evals/bench/stack.sh up TWIN"
  # Only the default twin was hydrated before the record `plane`.
  twin="$(state_get hydrated | cut -d' ' -f1)"
  [ -n "$twin" ] || fail "the bench stack holds no twin; run: apps/backend/evals/bench/stack.sh up"
  org="$(twin_value "$twin" t.ctxOrg)"
  workspace="$(twin_value "$twin" t.ctxWorkspace)"
  version="$(psql_owner -d ctxpipe -c "select (projection_version::jsonb)->>0 from knowledge_state where workspace_id = 'ws_${org//-/_}_$workspace'")"
  [ -n "$version" ] || fail "the hydrated database has no projection of $org/$workspace; run: apps/backend/evals/bench/stack.sh up $twin"
  plane_id "$repo" "$version"
}

# The bench users of the personal agent keys (`up`), their memberships and
# their keys, from the hydrated database of the twin (t_db) to the database $1. A plane
# database that was copied before `up` made those keys, or before `up` made
# them again, does not have the current rows. Each row is added, or replaces
# the row of $1 with its id. The copy takes the columns of the hydrated
# database.
copy_agent_keys() {
  local keyed="select reference_id from apikeys where config_id = 'default' and name like 'bench-%'"
  local table where columns excluded
  for table in users members apikeys; do
    case "$table" in
      users) where="id in ($keyed)" ;;
      members) where="user_id in ($keyed)" ;;
      apikeys) where="config_id = 'default' and name like 'bench-%'" ;;
    esac
    columns="$(psql_owner -d "$t_db" -c "select string_agg(quote_ident(column_name), ',' order by ordinal_position) from information_schema.columns where table_schema = 'public' and table_name = '$table'")"
    excluded="excluded.${columns//,/,excluded.}"
    psql_owner -d "$t_db" -c "copy (select $columns from $table where $where) to stdout" |
      psql_owner -d "$1" -c "create temp table agent_rows (like $table)" -c "copy agent_rows ($columns) from stdin" \
        -c "insert into $table ($columns) select $columns from agent_rows on conflict (id) do update set ($columns) = row($excluded)" >/dev/null
  done
}

# A fresh copy $2 of the Postgres database $1. A copy needs a template with
# no session: codesearch keeps its idle sessions to the hydrated database,
# and opens them again at its next query.
copy_database() {
  psql_owner -d postgres -c "select count(pg_terminate_backend(pid)) from pg_stat_activity where datname = '$1' and pid <> pg_backend_pid()" \
    -c "drop database if exists $2 with (force)" -c "create database $2 template $1" >/dev/null
}

# The knowledge plane of the backend of the checkout $1: b_plane (its id),
# b_template (the Postgres database that the copy of the backend comes
# from) and b_clickhouse (the URL of its ClickHouse database). A build whose
# projection made the hydrated database reads it. Each other projection has
# a plane of its own (`plane_<id>` in Postgres and in ClickHouse), which the
# first build that needs it hydrates with its own code and its own spend cap.
# The builds of later generations with the same projection read it again.
plane_of() {
  local checkout="$1" twin
  b_plane="$(plane_id "$checkout")"
  if [ "$b_plane" = "$(base_plane)" ]; then
    b_template="$t_db" b_clickhouse="$t_ch"
    return 0
  fi
  b_template="$t_plane$b_plane"
  b_clickhouse="$clickhouse_server/$b_template"
  twin="$(state_get "hydrated$t_sfx" | cut -d' ' -f1)"
  [ -n "$twin" ] || fail "the bench stack holds no twin of $t_db; run: apps/backend/evals/bench/stack.sh up TWIN"
  [ "$(state_get "$b_template")" != "$(hydrate_target "$twin@$b_plane" "$twin")" ] || return 0
  if [ -z "$(psql_owner -d postgres -c "select 1 from pg_database where datname = '$b_template'")" ]; then
    # A new plane starts from a copy of the hydrated database (the org, its
    # key, the Workspace, and the repository rows of the code index) with no
    # head of the knowledge plane, and from an empty ClickHouse database. So
    # the hydrate projects each file with the code of the build, and a
    # projection that did not run cannot look ready. A stopped hydrate
    # continues on the same databases at the next start.
    copy_database "$t_db" "$b_template"
    psql_owner -d "$b_template" -c "delete from knowledge_branch_heads" -c "delete from knowledge_state" >/dev/null
    curl -sSf "$clickhouse_server/" --data-binary "DROP DATABASE IF EXISTS $b_template" >/dev/null
    curl -sSf "$clickhouse_server/" --data-binary "CREATE DATABASE $b_template" >/dev/null
  fi
  migrate "$checkout" "$b_template" CLICKHOUSE_URL="$b_clickhouse"
  hydrate "$b_template" "$twin@$b_plane" "$twin" "$checkout" "$b_template" "$b_clickhouse"
}

# The repositories of the Workspace of org $1 in codesearch: "SERVED TOTAL
# ISSUES", where SERVED repositories serve the commit that their git source
# pins, and ISSUES of them have no full SCIP index (complete_with_issues).
indexed() {
  psql_owner -d "$t_db" -F ' ' -c "select count(*) filter (where r.last_ingested_hash = s.scope->>'commit'), count(*),
      count(*) filter (where r.last_ingested_hash = s.scope->>'commit' and r.indexing_status = 'complete_with_issues')
    from workspace_sources s join repositories r on r.org_id = s.org_id and r.git_url = s.scope->>'url'
    where s.workspace_id = 'ws_${1//-/_}_$2' and s.provider = 'git' and s.status = 'ok'"
}

# The repositories of the Workspace of org $1 that serve their pin with an
# incomplete SCIP index, as `owner/name, owner/name`.
scip_gaps() {
  psql_owner -d "$t_db" -c "select string_agg(regexp_replace(r.git_url, '^https://github.com/', ''), ', ' order by r.git_url)
    from workspace_sources s join repositories r on r.org_id = s.org_id and r.git_url = s.scope->>'url'
    where s.workspace_id = 'ws_${1//-/_}_$2' and s.provider = 'git' and s.status = 'ok'
      and r.last_ingested_hash = s.scope->>'commit' and r.indexing_status = 'complete_with_issues'"
}

# Index the repositories of the Workspace at their pins in codesearch, with
# only the codesearch steps of an ingestion (index-repos.ts): no model call.
# `--rebuild` indexes each repository again, also one that serves its pin;
# `--reindex` also each repository with an incomplete SCIP index.
index_repos() {
  local org="$1" workspace="$2" mode="${3:-}" log
  log="$state/index-$(date -u +%Y%m%dT%H%M%SZ).log"
  echo "stack.sh: index the repositories of $org/$workspace in codesearch; log $log" >&2
  local started=$SECONDS status=0
  backend_env "$state" DATABASE_URL="$db_app/$t_db" AUTH_SECRET="$(auth_secret)" CODESEARCH_URL="$t_codesearch" \
    ${ORGBENCH_GITHUB_TOKEN:+ORGBENCH_GITHUB_TOKEN="$ORGBENCH_GITHUB_TOKEN"} \
    OPENWORKFLOW_NAMESPACE_ID=knowledge-eval-bench-index -- \
    bun --no-env-file "$bench/index-repos.ts" --org "$org" --workspace "$workspace" $mode >"$log" 2>&1 || status=$?
  [ "$status" = 0 ] || fail "the index failed (exit $status): $log"
  echo "stack.sh: indexed in $((SECONDS - started)) s" >&2
}

up() {
  local twin="$default_twin" reindex="" arg
  for arg in "$@"; do
    case "$arg" in
      --reindex) reindex=--reindex ;;
      --cap-usd=*) call_cap_usd="${arg#*=}" ;;
      -*) fail "usage: stack.sh up [TWIN] [--reindex] [--cap-usd=USD]" ;;
      *) twin="$arg" ;;
    esac
  done
  mkdir -p "$state/git" "$state/otel"
  local source sha name
  source="$(twin_value "$twin" t.context.repo)"
  sha="$(twin_sha "$twin")"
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

  # A running store stays as it is (--no-recreate): its configuration names
  # files of the checkout that started it, and a restart would stop the runs
  # of other checkouts. A new pin of an image needs `down`, then `up`.
  compose up --detach --no-recreate --build --wait postgres clickhouse git otel >&2
  # Codesearch is built from this checkout only when its image is missing:
  # its indexes stay valid for each checkout. A twin of another org has its
  # own (serve_twin).
  twin_place "$twin"
  [ -n "$t_own" ] || compose up --detach --no-recreate --wait codesearch >&2

  serve_twin "$twin" "$reindex"
  status "$twin"
}

# Serve the twin $1 on the running stores. $2 is `--reindex` or empty.
# First, migrate the database of the twin with the checkout of this script.
# Do this also when no hydrate runs: the indexer and the key minting of this
# checkout need its schema. Then hydrate the twin if it needs a hydrate,
# index it, and mint the keys.
serve_twin() {
  local twin="$1" reindex="$2" org workspace
  org="$(twin_value "$twin" t.ctxOrg)"
  workspace="$(twin_value "$twin" t.ctxWorkspace)"
  twin_place "$twin"
  if [ -n "$t_own" ] && [ -z "$(psql_owner -d postgres -c "select 1 from pg_database where datname = '$t_db'")" ]; then
    psql_owner -d postgres -c "create database $t_db" >/dev/null
    curl -sSf "$clickhouse_server/" --data-binary "CREATE DATABASE IF NOT EXISTS $t_db" >/dev/null
  fi
  migrate "$repo" "$t_db" CLICKHOUSE_URL="$t_ch"
  # The projection of the hydrate is the plane of this checkout: a build with
  # the same projection reads it.
  if [ "$(state_get "hydrated$t_sfx")" != "$(hydrate_target "$twin" "$twin")" ]; then
    hydrate "hydrated$t_sfx" "$twin" "$twin" "$repo" "$t_db" "$t_ch"
    state_set "plane$t_sfx" "$(plane_id "$repo")"
  fi
  # The codesearch of a twin of another org reads the database of its twin.
  # Only the runs of that twin use it, so a change of its configuration (for
  # example its port or its image) recreates it. Its image must exist: a
  # build here would take the code of this checkout, not the code of the tag.
  if [ -n "$t_own" ]; then
    docker image inspect "$t_cs_image" >/dev/null 2>&1 ||
      fail "no image $t_cs_image (codesearchImage of $twin): build it with docker build -f apps/codesearch/Dockerfile -t $t_cs_image . in a checkout of the commit that it names"
    twin_compose up --detach --wait codesearch-twin >&2
  fi

  # A repository that serves its pin already is not indexed again, unless
  # codesearch or Postgres has a new volume since the last index. A gap in
  # its SCIP index is indexed again only with --reindex: the gaps of the
  # Zulip twin do not change from one run to the next (CTX-1728).
  local served total _
  read -r served total _ <<<"$(indexed "$org" "$workspace")"
  if [ "$(state_get "indexed$t_sfx")" != "$org $(index_volumes)" ]; then
    index_repos "$org" "$workspace" --rebuild
  elif [ "$served" != "$total" ] || [ -n "$reindex" ]; then
    index_repos "$org" "$workspace" $reindex
  fi
  state_set "indexed$t_sfx" "$org $(index_volumes)"

  # The org key of the CTX arm on this stack, in the login keychain item of
  # the org (orgbench-local-api-key for the default twin). mint-key.ts
  # writes it to a file of mode 0600, and the keychain reads it from a pipe.
  if [ "$(state_get "key$t_sfx")" != "$org $(volume_id)" ] || ! keychain "$t_keyitem" "$USER" >/dev/null; then
    local file="$state/key-$org"
    rm -f "$file"
    backend_env "$state" DATABASE_URL="$db_app/$t_db" AUTH_SECRET="$(auth_secret)" AUTH_BASE_URL="http://host.docker.internal:$port" -- \
      bun --no-env-file "$bench/mint-key.ts" --org "org_${org//-/_}" --out "$file" >&2
    keep_key "$t_keyitem" "$file"
    state_set "key$t_sfx" "$org $(volume_id)"
  fi
  # One personal key for each agent slot of run.py (its MAX_AGENTS), in the
  # keychain items orgbench-local-user-key-1 to -N of the default twin
  # (orgbench-local-user-key-<ctxOrg>-1 to -N of another org): with one key for each agent, each agent is its own principal of the
  # MCP server, as each person who connects is. Its in-flight limit then
  # applies to one agent, not to all agents of a build together.
  local agent_slots
  agent_slots="$(sed -n 's/^MAX_AGENTS = \([0-9]*\)$/\1/p' "$runner/run.py")"
  [ -n "$agent_slots" ] || fail "no MAX_AGENTS in $runner/run.py"
  local i ready=1
  for i in $(seq 1 "$agent_slots"); do
    keychain "$t_userkey$i" "$USER" >/dev/null || ready=
  done
  if [ "$(state_get "userkeys$t_sfx")" != "$org $(volume_id) $agent_slots" ] || [ -z "$ready" ]; then
    for i in $(seq 1 "$agent_slots"); do
      local file="$state/user-key-$org-$i"
      rm -f "$file"
      backend_env "$state" DATABASE_URL="$db_app/$t_db" AUTH_SECRET="$(auth_secret)" AUTH_BASE_URL="http://host.docker.internal:$port" -- \
        bun --no-env-file "$bench/mint-key.ts" --org "org_${org//-/_}" --out "$file" --personal >&2
      keep_key "$t_userkey$i" "$file"
    done
    state_set "userkeys$t_sfx" "$org $(volume_id) $agent_slots"
  fi
}

status() {
  local twin="${1:-$default_twin}" source sha org workspace served running
  source="$(twin_value "$twin" t.context.repo)"
  sha="$(twin_sha "$twin")"
  org="$(twin_value "$twin" t.ctxOrg)"
  workspace="$(twin_value "$twin" t.ctxWorkspace)"
  local fix="run: apps/backend/evals/bench/stack.sh up $twin"
  twin_place "$twin"
  running="$(compose ps --status running --services 2>/dev/null | sort | tr '\n' ' ')"
  local service
  for service in clickhouse git otel postgres $([ -n "$t_own" ] || echo codesearch); do
    case " $running" in *" $service "*) ;; *) fail "the bench stack is not up (running: ${running:-none}); $fix" ;; esac
  done
  [ "$(state_get "hydrated$t_sfx")" = "$twin $source $sha $(hydrate_volumes)" ] || fail "the bench stack does not hold $twin at $sha; $fix"
  served="$(psql_owner -d "$t_db" -c "select last_sha from knowledge_state where workspace_id = 'ws_${org//-/_}_$workspace'")"
  [ "$served" = "$sha" ] || fail "the knowledge plane of the bench stack serves ${served:-nothing}, not $sha; $fix"
  [ -z "$t_own" ] || [ -n "$(twin_compose ps --status running --services 2>/dev/null)" ] ||
    fail "the codesearch of $twin ($t_project) is not up; $fix"
  local repos indexed_repos total issues
  read -r indexed_repos total issues <<<"$(indexed "$org" "$workspace")"
  repos="$indexed_repos of $total repositories serve their pin in codesearch"
  [ "$indexed_repos" = "$total" ] && [ "$(state_get "indexed$t_sfx")" = "$org $(index_volumes)" ] ||
    fail "$repos, indexed for the volumes $(state_get "indexed$t_sfx" | cut -d' ' -f2-) (now: $(index_volumes)); $fix"
  # find_symbol has no SCIP answer for the part of a repository that a SCIP
  # indexer failed on; search_code is complete.
  [ "${issues:-0}" = 0 ] ||
    repos="$repos; an incomplete SCIP index in $(scip_gaps "$org" "$workspace") (CTX-1728: a SCIP indexer runs for a subproject that it cannot build, such as scip-java for an Android part); to index them again: apps/backend/evals/bench/stack.sh up $twin --reindex"
  { [ "$(state_get "key$t_sfx")" = "$org $(volume_id)" ] && keychain "$t_keyitem" "$USER" >/dev/null; } ||
    fail "no org key of $org for this stack in the keychain item $t_keyitem; $fix"
  echo "stack.sh: up; $org/$workspace serves $sha on the knowledge plane $(base_plane); $repos; backend $(slot && backend_pid >/dev/null && echo "of $(state_get backend)" || echo "not running")"
}

# The slot of a backend: the options `--name NAME --port PORT` of a build of a
# generation (run.py), else the one backend of the smoke check, and
# `--twin TWIN` (default: the default twin), whose databases and state keys
# the backend reads (twin_place). A named
# backend has its own port, pid file, log, copy of the hydrated database and
# environment of spans (local-bench-NAME), so that the builds of a generation
# run side by side on the same stores.
slot() {
  b_name="" b_port="$port"
  local twin="$default_twin"
  while [ $# -gt 0 ]; do
    case "$1" in
      --cap-usd=*)
        call_cap_usd="${1#*=}"
        shift
        ;;
      --name | --port | --twin)
        [ $# -ge 2 ] || fail "$1 needs a value"
        case "$1" in --name) b_name="$2" ;; --port) b_port="$2" ;; *) twin="$2" ;; esac
        shift 2
        ;;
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
  twin_place "$twin"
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
    # Only PATH and HOME: the environment of the caller (the keys of run.py)
    # does not reach the install scripts. This is no sandbox: a candidate ref
    # is trusted code that runs on this host as this user, as its backend does.
    backend_env "$dir" -- pnpm install --frozen-lockfile >&2 || fail "pnpm install failed in $dir"
    touch "$dir.ready"
  fi
  echo "$dir"
}

backend_start() {
  local checkout
  checkout="$(cd "${1:?stack.sh backend start CHECKOUT}" && pwd)"
  [ -d "$checkout/apps/backend/node_modules" ] || fail "$checkout has no node_modules: run pnpm install there"
  # The secret scrubber of the backend is the converter of the checkout
  # (ADR-072): the server does not start without it. Cargo reuses an earlier
  # build, and builds with the Rust of the pin (rust-toolchain.toml), with
  # only PATH and HOME, as `pnpm checks:prepare converter` does.
  if [ -d "$checkout/apps/backend/converter" ]; then
    backend_env "$checkout/apps/backend/converter" -- cargo build --release --locked >"$state/converter$b_suffix.log" 2>&1 ||
      fail "the converter of $checkout did not build: $state/converter$b_suffix.log"
  fi
  mkdir -p "$state"
  # Before the lock: the first build of a new projection hydrates its plane.
  plane_of "$checkout"
  # One backend at a time: the lock is the pid file, made with noclobber.
  if ! (set -o noclobber && echo "$$" >"$b_pid_file") 2>/dev/null; then
    backend_pid >/dev/null && fail "the backend of $(state_get "backend$b_suffix") runs; stop it first (stack.sh backend stop${b_name:+ --name $b_name})"
    # Only one start takes over a stale lock (an exclusive folder), and it
    # removes the pid file only when the process of the file is gone. An
    # empty file is the lock of a start that writes its id now.
    mkdir "$state/backend$b_suffix.takeover" 2>/dev/null ||
      fail "another backend starts now (if none does, remove $state/backend$b_suffix.takeover)"
    local stale
    stale="$(cat "$b_pid_file" 2>/dev/null)" || true
    if [ -z "$stale" ] || kill -0 "$stale" 2>/dev/null; then
      rmdir "$state/backend$b_suffix.takeover"
      fail "another backend starts now"
    fi
    rm -f "$b_pid_file"
    if ! (set -o noclobber && echo "$$" >"$b_pid_file") 2>/dev/null; then
      rmdir "$state/backend$b_suffix.takeover"
      fail "another backend starts now"
    fi
    rmdir "$state/backend$b_suffix.takeover"
  fi
  trap 'rm -f "$b_pid_file"' EXIT
  # A server that this script did not start must not answer for the checkout.
  ! curl -s -o /dev/null "http://127.0.0.1:$b_port/.status" ||
    fail "a server that this script did not start listens on port $b_port; stop it first"
  # Each backend reads a fresh copy of the database of its plane, with the
  # migrations of its checkout: a migration of a branch never reaches the
  # copy of the next one.
  copy_database "$b_template" "$b_db"
  copy_agent_keys "$b_db"
  # The ClickHouse database of a plane is shared by each backend on it. The
  # migrations of the checkout bring it up to the schema of that checkout. A
  # ClickHouse migration only adds a nullable column or a table, so an older
  # backend on the stack still reads it (CTX-1782).
  migrate "$checkout" "$b_db" CLICKHOUSE_URL="$b_clickhouse"
  # The bench key has no request rate limit: the spend cap of run.py limits
  # it. A build before CTX-1760 limits each key to 1,000 requests in an hour
  # (the `rate_limit_enabled` of its row), and a generation goes above that:
  # the backend then refuses each run with 429. Better Auth refuses this
  # value in a request (a server-only property), so the copy gets it here.
  # It also applies to a key that an earlier `up` made.
  psql_owner -d "$b_db" -c "update apikeys set rate_limit_enabled = false" >/dev/null
  : >"$b_log"
  # Loopback only: the MCP proxy of a trial reaches it as host.docker.internal,
  # and no other host reaches a backend that holds the model key.
  backend_env --pid-file "$b_pid_file" "$checkout/apps/backend" PORT="$b_port" LISTEN_HOST=127.0.0.1 \
    DATABASE_URL="$db_app/$b_db" CLICKHOUSE_URL="$b_clickhouse" AUTH_SECRET="$(auth_secret)" CODESEARCH_URL="$t_codesearch" \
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
      echo "stack.sh: the backend of $checkout serves $b_mcp on the knowledge plane $b_plane (spans: $b_env); log $b_log" >&2
      # For a caller (scripts/checks/evals.mjs, run.py): the MCP, the environment of its spans and its plane.
      printf '{"mcpUrl":"%s","telemetryEnv":"%s","plane":"%s"}\n' "$b_mcp" "$b_env" "$b_plane"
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

# Sourced (a test of a function): define the functions, run no command.
[ "${BASH_SOURCE[0]}" = "$0" ] || return 0

case "${1:-}" in
  up)
    shift
    up "$@"
    ;;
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
      *) fail "usage: stack.sh backend start CHECKOUT [--name NAME --port PORT] [--twin TWIN] | stack.sh backend stop [--name NAME]" ;;
    esac
    ;;
  checkout) checkout "${2:-}" ;;
  key)
    twin_place "${2:?stack.sh key TWIN}"
    keychain "$t_keyitem" "$USER" || fail "no key $t_keyitem; run: apps/backend/evals/bench/stack.sh up $2"
    ;;
  spent) hydrate_spent "${2:?stack.sh spent TWIN}" ;;
  ingested) ingested "${2:?stack.sh ingested TWIN}" ;;
  plane) plane_id "${2:?stack.sh plane CHECKOUT [VERSION]}" "${3:-}" ;;
  down)
    # Each backend: the one of the smoke check and each build of a generation.
    for file in "$state"/backend*.pid; do
      [ -e "$file" ] || continue
      b_pid_file="$file"
      backend_stop
    done
    # First the codesearch of each twin of another org: it uses the network of the stores.
    for project in $(docker compose ls --all --quiet --filter name=ctxpipe-bench-); do
      docker compose -p "$project" down >&2
    done
    compose down >&2
    ;;
  *) fail "usage: stack.sh up [TWIN] [--reindex] [--cap-usd=USD] | status [TWIN] | backend start CHECKOUT [--name NAME --port PORT] [--twin TWIN] [--cap-usd=USD] | backend stop [--name NAME] | checkout REF | plane CHECKOUT [VERSION] | key TWIN | spent TWIN | ingested TWIN | down" ;;
esac
