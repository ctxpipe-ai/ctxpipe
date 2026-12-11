import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, it } from "vitest"

/*
 * `stack.sh up` of an OrgBench twin indexes the repositories of the twin
 * (`index_repos`) with the indexer of the checkout of `stack.sh`. The
 * workflow tables of that indexer must have the schema of the same checkout,
 * also when no hydrate runs (CTX-1912: the index of a twin that was hydrated
 * with an older checkout failed on a missing column). The test sources
 * `stack.sh` and replaces only the commands that need the bench stack: the
 * migration, the environment runner and the secret.
 */

const STACK = new URL("../../evals/bench/stack.sh", import.meta.url).pathname
const REPO = new URL("../../../..", import.meta.url).pathname.replace(/\/$/, "")

let state: string

beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), "orgbench-index-migrate-"))
})

afterEach(() => rmSync(state, { recursive: true, force: true }))

it("migrates the twin database with the checkout of stack.sh before the indexer runs", () => {
  const calls = join(state, "calls")
  const script = `
    source "${STACK}"
    state="${state}" t_db=twin_example t_ch=http://clickhouse.invalid/twin_example t_codesearch=http://codesearch.invalid
    migrate() { echo "migrate $*" >>"${calls}"; }
    auth_secret() { echo secret; }
    backend_env() {
      shift
      while [ "$1" != -- ]; do shift; done
      shift
      echo "run $*" >>"${calls}"
    }
    index_repos orgbench-example example
  `
  execFileSync("bash", ["-c", script], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    stdio: "pipe",
  })
  const lines = readFileSync(calls, "utf8").trim().split("\n")
  expect(lines).toEqual([
    `migrate ${REPO} twin_example CLICKHOUSE_URL=http://clickhouse.invalid/twin_example`,
    `run bun --no-env-file ${REPO}/apps/backend/evals/bench/index-repos.ts --org orgbench-example --workspace example`,
  ])
})
