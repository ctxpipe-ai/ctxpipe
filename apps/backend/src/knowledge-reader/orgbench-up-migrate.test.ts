import { execFileSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, it } from "vitest"

/*
 * `stack.sh up` serves a twin (`serve_twin`) with the code of the checkout of
 * `stack.sh`: the hydrate, the indexer and the key minting. Their tables must
 * have the schema of the same checkout, also when no hydrate runs (CTX-1912:
 * the index of a twin that was hydrated with an older checkout failed on a
 * missing column). So `serve_twin` migrates the database of the twin once,
 * first. The test sources `stack.sh` and runs its real functions. Only the
 * environment is fake: `bun` records each call with its database and writes
 * the output of hydrate-twin.ts and mint-key.ts, `docker` answers as stores
 * that hold an indexed twin, and `security` is a keychain that stores an item
 * but finds none.
 */

const STACK = new URL("../../evals/bench/stack.sh", import.meta.url).pathname
const REPO = new URL("../../../..", import.meta.url).pathname.replace(/\/$/, "")
const BENCH = `${REPO}/apps/backend/evals/bench`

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
  ["a hydrate and the index run", false, false],
  ["the index runs", true, false],
  ["no hydrate and no index run", true, true],
])(
  "migrates the twin database once, before the rest, when %s",
  (_case, hydrated, indexed) => {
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
while [ $# -gt 0 ]; do
  if [ "$1" = --out ]; then
    if [ -d "$2" ]; then echo '{"spentUsd":0}' >"$2/hydrate.json"; else echo key >"$2"; fi
  fi
  shift
done
exit 0`,
    )
    // A volume has one creation time; the stores hold 10 indexed repositories.
    fake(
      bin,
      "docker",
      `case "$*" in *"volume inspect"*) echo created ;; *psql*) echo "10 10 0" ;; esac
exit 0`,
    )
    // `security -i` stores an item; a find finds none.
    fake(
      bin,
      "security",
      `[ "$1" = -i ] && { cat >/dev/null; exit 0; }\nexit 1`,
    )
    const script = `
      source "${STACK}"
      state="${state}"
      twin_place "$default_twin"
      ${hydrated ? 'state_set hydrated "$(hydrate_target "$default_twin" "$default_twin")"' : ""}
      ${indexed ? 'state_set indexed "$(twin_value "$default_twin" t.ctxOrg) $(index_volumes)"' : ""}
      serve_twin "$default_twin" ""
    `
    execFileSync("bash", ["-c", script], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: process.env.HOME,
        USER: "bench",
        MODEL_PROVIDER_API_KEY: "no-model-key",
      },
      stdio: "pipe",
    })
    const lines = readFileSync(calls, "utf8").trim().split("\n")
    expect(lines[0]).toBe(
      `postgresql://ctxpipe:ctxpipe@127.0.0.1:5660/ctxpipe ${REPO}/apps/backend/src/db/migrate.ts`,
    )
    // The distinct scripts after the migration, in their order. A second
    // migration adds migrate.ts to them.
    const scripts = new Set(lines.slice(1).map((line) => line.split(" ")[1]))
    expect([...scripts]).toEqual([
      ...(hydrated ? [] : [`${BENCH}/hydrate-twin.ts`]),
      ...(indexed ? [] : [`${BENCH}/index-repos.ts`]),
      `${BENCH}/mint-key.ts`,
    ])
  },
)

it("keeps the keys in files of mode 0600 on a host with no keychain (Linux)", () => {
  const bin = join(dir, "bin")
  mkdirSync(bin)
  // A PATH with the tools of the functions, and no `security`.
  for (const tool of ["cat", "mkdir", "mv", "node"])
    symlinkSync(
      execFileSync("which", [tool], { encoding: "utf8" }).trim(),
      join(bin, tool),
    )
  writeFileSync(join(dir, "minted"), "the-key", { mode: 0o600 })
  const key = execFileSync(
    "/bin/bash",
    [
      "-c",
      `source "${STACK}"
      PATH="${bin}"
      keep_key an-item "${join(dir, "minted")}"
      keychain an-item bench`,
    ],
    { env: { PATH: process.env.PATH, HOME: dir, USER: "bench" } },
  )
  expect(key.toString()).toBe("the-key")
  expect(statSync(join(dir, ".config/orgbench/an-item")).mode & 0o777).toBe(
    0o600,
  )
})
