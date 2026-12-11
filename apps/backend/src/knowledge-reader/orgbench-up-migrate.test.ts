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
 * `stack.sh up` serves a twin (`serve_twin`) with the code of the checkout of
 * `stack.sh`: the indexer and the key minting. Their tables must have the
 * schema of the same checkout, also when no hydrate runs (CTX-1912: the
 * index of a twin that was hydrated with an older checkout failed on a
 * missing column). So `serve_twin` migrates the database of the twin once,
 * first. The test sources `stack.sh` and runs its real functions. Only the
 * environment is fake: `bun` records each call with its database and writes
 * the key file of mint-key.ts, `docker` answers as stores that hold an
 * indexed twin, and `security` is a keychain that stores an item but finds none.
 */

const STACK = new URL("../../evals/bench/stack.sh", import.meta.url).pathname
const REPO = new URL("../../../..", import.meta.url).pathname.replace(/\/$/, "")

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orgbench-up-migrate-"))
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

function fake(bin: string, name: string, body: string) {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(bin, name), 0o755)
}

it.each([
  ["the index runs", false],
  ["no index runs (the twin is indexed already)", true],
])(
  "migrates the twin database once, before the index and the key minting, when %s",
  (_case, indexed) => {
    const bin = join(dir, "bin")
    const state = join(dir, "state")
    const calls = join(dir, "calls")
    mkdirSync(bin)
    // The state folder of the bench stack, which `stack.sh up` makes first.
    mkdirSync(state)
    fake(
      bin,
      "bun",
      `echo "$DATABASE_URL $2" >>"${calls}"
while [ $# -gt 0 ]; do [ "$1" = --out ] && echo key >"$2"; shift; done
exit 0`,
    )
    // A volume has one creation time; the stores hold 10 indexed repositories.
    fake(
      bin,
      "docker",
      `case "$*" in *"volume inspect"*) echo created ;; *psql*) echo "10 10 0" ;; esac
exit 0`,
    )
    // \`security -i\` stores an item; a find finds none.
    fake(
      bin,
      "security",
      `[ "$1" = -i ] && { cat >/dev/null; exit 0; }\nexit 1`,
    )
    const script = `
    source "${STACK}"
    state="${state}"
    twin_place "$default_twin"
    # The twin is hydrated already: no hydrate runs.
    state_set hydrated "$(hydrate_target "$default_twin" "$default_twin")"
    ${indexed ? 'state_set indexed "$(twin_value "$default_twin" t.ctxOrg) $(index_volumes)"' : ""}
    serve_twin "$default_twin" "$(twin_value "$default_twin" t.ctxOrg)" "$(twin_value "$default_twin" t.ctxWorkspace)" ""
  `
    execFileSync("bash", ["-c", script], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: process.env.HOME,
        USER: "bench",
      },
      stdio: "pipe",
    })
    const lines = readFileSync(calls, "utf8").trim().split("\n")
    const scripts = lines.map((line) => line.split(" ")[1])
    expect(lines[0]).toBe(
      `postgresql://ctxpipe:ctxpipe@127.0.0.1:5660/ctxpipe ${REPO}/apps/backend/src/db/migrate.ts`,
    )
    expect(
      scripts.filter((path) => path?.endsWith("/migrate.ts")),
    ).toHaveLength(1)
    expect(scripts.slice(1)).toEqual([
      ...(indexed ? [] : [`${REPO}/apps/backend/evals/bench/index-repos.ts`]),
      ...Array(9).fill(`${REPO}/apps/backend/evals/bench/mint-key.ts`),
    ])
  },
)
