import { execFileSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, it } from "vitest"

/*
 * `stack.sh up` of an OrgBench twin indexes the repositories of the twin
 * (`index_repos`) with the indexer of the checkout of `stack.sh`. The
 * workflow tables of that indexer must have the schema of the same checkout,
 * also when no hydrate runs (CTX-1912: the index of a twin that was hydrated
 * with an older checkout failed on a missing column). The test sources
 * `stack.sh` and runs its real functions. Only the environment is fake: a
 * `bun` first on PATH writes each call, with its database, to a file.
 */

const STACK = new URL("../../evals/bench/stack.sh", import.meta.url).pathname
const REPO = new URL("../../../..", import.meta.url).pathname.replace(/\/$/, "")

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orgbench-index-migrate-"))
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

it("migrates the twin database with the checkout of stack.sh before the indexer runs", () => {
  const bin = join(dir, "bin")
  const calls = join(dir, "calls")
  mkdirSync(bin)
  // The state folder of the bench stack, which `stack.sh up` makes first.
  mkdirSync(join(dir, "state"))
  writeFileSync(
    join(bin, "bun"),
    `#!/bin/sh\necho "$DATABASE_URL $*" >>"${calls}"\n`,
  )
  chmodSync(join(bin, "bun"), 0o755)
  const script = `
    source "${STACK}"
    state="${join(dir, "state")}" t_db=twin_example
    t_ch=http://clickhouse.invalid/twin_example t_codesearch=http://codesearch.invalid
    index_repos orgbench-example example
  `
  execFileSync("bash", ["-c", script], {
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME },
    stdio: "pipe",
  })
  expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
    `postgresql://ctxpipe:ctxpipe@127.0.0.1:5660/twin_example --no-env-file ${REPO}/apps/backend/src/db/migrate.ts`,
    `postgresql://ctxpipe_app:ctxpipe@127.0.0.1:5660/twin_example --no-env-file ${REPO}/apps/backend/evals/bench/index-repos.ts --org orgbench-example --workspace example`,
  ])
})
