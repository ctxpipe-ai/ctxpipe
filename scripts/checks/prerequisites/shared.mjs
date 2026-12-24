import { execFileSync, spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { hostname } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

// The helpers of the prerequisites (../prerequisites.mjs). Each prerequisite
// module imports this file, so the key of each check that has a prerequisite
// holds it: a change here misses the stored passes of all those checks.

export const root = fileURLToPath(new URL("../../../", import.meta.url))
export const backend = createRequire(join(root, "apps/backend/package.json"))

// Runs `prepare` when node started the module at `url`: prerequisites.mjs
// starts each prerequisite in a process of its own. It writes the result as
// one JSON line to stdout: {} when the prerequisite is ready, else {"error"}
// with the cause and the fix. When the prerequisite sets or changes
// environment variables (postgres sets DATABASE_URL), the line holds them in
// "env", and the starting process sets them for the checks and for the next
// prerequisites. Then the process stays until its stdin ends. The starting
// process does not end stdin, so stdin ends when that process ends. Thus a
// prerequisite can hold a thing until the checks end, as the chat sandbox
// image does.
export async function serve(url, prepare) {
  if (process.argv[1] !== fileURLToPath(url)) return
  process.stdin.on("end", () => process.exit()).resume()
  const before = { ...process.env }
  let result = {}
  try {
    await prepare()
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name, value]) => before[name] !== value,
      ),
    )
    if (Object.keys(env).length) result = { env }
  } catch (error) {
    result = { error: String(error?.message ?? error) }
  }
  process.stdout.write(`${JSON.stringify(result)}\n`)
}

// Runs a command with its output on stderr. Throws `fix` when it fails.
export const step = (command, args, fix, cwd = root, env = process.env) => {
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: ["ignore", 2, 2],
    timeout: 1_800_000,
  })
  if (result.error || result.status !== 0)
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.error?.message ?? `exit ${result.status}`}). ${fix}`,
    )
}
// Pulls an image. A pull can fail for a short time in containerd ("failed
// commit on ref ... rename ...") or at the registry, and the next pull of the
// same image works at once. Thus a failed pull tries again, 3 tries in
// total, after a short wait of 200 ms and then 500 ms. The waits are short, so
// that the tests of a failed pull do not wait long. Only the pull tries again:
// the other docker steps do not.
export const pull = (args, fix) => {
  const waits = [200, 500]
  for (let tries = 1; ; tries++)
    try {
      return step("docker", ["pull", ...args], fix)
    } catch (error) {
      if (tries > waits.length)
        throw new Error(`After ${tries} tries: ${error.message}`)
      process.stderr.write(
        `docker pull failed. Try ${tries + 1} of ${waits.length + 1} starts in ${waits[tries - 1]} ms.\n`,
      )
      // A synchronous wait: the prerequisites that pull are synchronous.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waits[tries - 1])
    }
}
export const quiet = (command, args, fix, env = process.env) => {
  try {
    return execFileSync(command, args, {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 60_000,
    }).trim()
  } catch {
    throw new Error(`${command} ${args.join(" ")} failed. ${fix}`)
  }
}
// The label of a container that a prerequisite makes: its owner. When the
// owner is gone, the next test run removes it (scripts/ci/test-containers.mjs).
export const testLabel = () =>
  `ai.ctxpipe.test=${process.env.CTXPIPE_TEST_OWNER || `${hostname()}/${process.pid}`}`
export const required = (name, fix) => {
  if (!process.env[name]) throw new Error(`${name} is not set. ${fix}`)
  return process.env[name]
}
export const declared = (file, pattern) => {
  const value = readFileSync(join(root, file), "utf8").match(pattern)?.[1]
  if (!value) throw new Error(`Cannot read ${pattern} from ${file}`)
  return value
}
export const pgQuery = async (sql) => {
  const { Pool } = backend("pg")
  const pool = new Pool({
    connectionString: required(
      "DATABASE_URL",
      "Start Postgres (pnpm dev:infra) and set DATABASE_URL.",
    ),
    connectionTimeoutMillis: 5_000,
  })
  try {
    return (await pool.query(sql)).rows
  } finally {
    await pool.end()
  }
}
// The pinned versions of the services, the digest of each image and the
// previous release (scripts/ci/service-pins.json). A lane lists the file as
// an input, so a change of a pin changes the key of a check.
export const pins = JSON.parse(
  readFileSync(join(root, "scripts/ci/service-pins.json"), "utf8"),
)
