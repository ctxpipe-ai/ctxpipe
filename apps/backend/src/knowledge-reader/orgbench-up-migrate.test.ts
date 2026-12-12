import { execFileSync, spawnSync } from "node:child_process"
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

it("gives a hydrate the cap of its call in place of the cap over all attempts, and reports the spend of all attempts", () => {
  const state = join(dir, ".cache/ctxpipe-bench/stack")
  // An attempt of $6, the whole default cap, and one that stopped with no record.
  for (const [name, target, files] of [
    ["one", "zulip-v2 repo sha", { "hydrate.json": '{"spentUsd":6}' }],
    ["two", "zulip-v2@17_abc repo sha", { cap: "1.5" }],
    ["other", "zulip-v2-more repo sha", { cap: "9" }],
  ] as const) {
    mkdirSync(join(state, "hydrate", name), { recursive: true })
    writeFileSync(join(state, "hydrate", name, "target"), target)
    for (const [file, text] of Object.entries(files))
      writeFileSync(join(state, "hydrate", name, file), text)
  }
  const spent = execFileSync(STACK, ["spent", "zulip-v2"], {
    env: { PATH: process.env.PATH, HOME: dir, USER: "bench" },
    encoding: "utf8",
  })
  expect(spent.trim()).toBe("7.5")
  const bin = join(dir, "bin")
  mkdirSync(bin)
  fake(
    bin,
    "bun",
    `while [ $# -gt 0 ]; do
  [ "$1" = --cap-usd ] && echo "$2" >"${dir}/given"
  [ "$1" = --out ] && echo '{"spentUsd":0}' >"$2/hydrate.json"
  shift
done
exit 0`,
  )
  fake(bin, "docker", "echo created")
  fake(bin, "security", "exit 1")
  const hydrate = () =>
    spawnSync(
      "bash",
      [
        "-c",
        `source "${STACK}"
twin_place "$default_twin"
call_cap_usd=2.25
auth_secret() { echo secret; }
hydrate key "$default_twin" "$default_twin" "$repo" db http://clickhouse.invalid`,
      ],
      {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: dir,
          USER: "bench",
          MODEL_PROVIDER_API_KEY: "no-model-key",
        },
        encoding: "utf8",
      },
    )
  expect(hydrate().status).toBe(0)
  expect(readFileSync(join(dir, "given"), "utf8").trim()).toBe("2.25")
  // Exit code 3 is the stop of the cap, not a failure of a service.
  fake(
    bin,
    "bun",
    `while [ $# -gt 0 ]; do
  [ "$1" = --out ] && echo '{"spentUsd":2.2}' >"$2/hydrate.json"
  shift
done
exit 3`,
  )
  const { status, stderr } = hydrate()
  expect(status).toBe(1)
  expect(stderr).toContain("the spend cap of $2.25 stopped the hydrate")
  expect(stderr).toContain("it continues. All attempts together spent $2.2.")
})
