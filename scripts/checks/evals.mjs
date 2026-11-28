import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// The eval checks: the smoke tier of OrgBench (lane `bench`, CTX-1665). It
// costs model money, so it is stochastic, and its manifest entry has
// `selectBy: "inputs"`: a selector selects it only when a file of the tool
// surface changes (its `inputs`), by no other rule and no model step. As a
// stochastic check, it has no key and stores no pass. The smoke tier of
// `apps/backend/evals/bench/run.py` keeps one verdict for each hash of the
// tool surface. The check reads the verdict of the tool surface of the
// checkout. When there is no verdict, the check runs the smoke tier on the
// host, which writes it; CI never runs the tier.
// Usage:
//   evals.mjs surface [<ref>]   prints the files and the hash of the tool surface

const root = fileURLToPath(new URL("../../", import.meta.url))
const tiers = "apps/backend/evals/bench/tiers.json"

// The tool surface that the CTX arm sees: each MCP tool with its name,
// description and input schema, the tool registry and framework, and the
// agent guidance of the plugin. Tests and latency checks are not part of it.
const code = [
  "apps/backend/src/mcp/tools.ts",
  "apps/backend/src/mcp/tools",
  "apps/backend/src/mcp/framework",
]
const guidance = "plugins/ctxpipe/skills"
const git = (args) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
  })

// The files of the tool surface in the checkout (tracked or new, not
// ignored), or at the revision `ref`, with a reader of their bytes.
function surface(ref) {
  const roots = ["--", ...code, guidance]
  const listed = ref
    ? git(["ls-tree", "-r", "--name-only", ref, ...roots])
    : git(["ls-files", "--cached", "--others", "--exclude-standard", ...roots])
  const files = [...new Set(listed.toString("utf8").split("\n"))]
    .filter((path) => path && !/\.(test|latency|intent)\./.test(path))
    .filter((path) => ref || existsSync(join(root, path)))
    .sort()
  const read = (path) =>
    ref ? git(["show", `${ref}:${path}`]) : readFileSync(join(root, path))
  return { files, read }
}

// The hash of the tool surface: each path and its bytes, in path order.
function surfaceHash({ files, read } = surface()) {
  const hash = createHash("sha256")
  for (const path of files)
    hash.update(path).update("\0").update(read(path)).update("\0")
  return hash.digest("hex")
}

// The folder of OrgBench on the host, and the verdict file of the smoke tier
// for a hash (run.py writes it).
const bench = () => join(homedir(), ".cache", "ctxpipe-bench")
const smokeVerdictPath = (hash) => join(bench(), "smoke", `${hash}.json`)
// The Harbor environment of the host, which each worktree shares.
const benchPython = () => join(bench(), "venv", "bin", "python")

export function listEvals() {
  return [
    {
      id: `eval:bench:${tiers}#smoke`,
      family: "eval",
      lane: "bench",
      root: "apps/backend/evals/bench",
      file: tiers,
      // Each code file, and the guidance folder: a deleted tool or framework
      // module changes an importer of it, which is an input, but a deleted
      // skill file can change nothing else.
      inputs: [
        ...surface().files.filter((path) => !path.startsWith(`${guidance}/`)),
        `${guidance}/**`,
      ],
      selectBy: "inputs",
      stochastic: true,
      portable: true,
      prerequisites: ["bench-smoke"],
      intent:
        "Catches a change of the MCP tool surface (a tool, its name, description or input schema, the registry, the agent guidance) that breaks a real agent: own-service errors, argument errors, no tool use. Never for any other change.",
    },
  ]
}

// Runs a command with its output on stderr (stdout of the runner carries
// only result records). Returns null when it exits 0, else the cause.
function quietly(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: ["ignore", 2, 2],
    ...options,
  })
  if (!result.error && result.status === 0) return null
  return result.error?.message ?? `exit ${result.status}`
}

// The bench stack of the host (apps/backend/evals/bench/stack.sh): the
// stores with the hydrated twin, and the backend of a checkout on them.
// ORGBENCH_STACK: another stack command (a stand-in in a test).
const stack = () =>
  process.env.ORGBENCH_STACK ?? join(root, "apps/backend/evals/bench/stack.sh")

// The `bench-smoke` prerequisite: the smoke tier has a verdict for the tool
// surface of this checkout, or this host can run the tier. CI never runs it:
// a paid run is only for an agent host. Without ORGBENCH_SMOKE_MCP_URL, the
// tier runs on the bench stack, which must be up and hydrated. The Harbor
// environment gets exactly the hash-pinned packages of this checkout before
// each run, because run.py gives it the keys.
export function prepareSmoke() {
  const hash = surfaceHash()
  if (existsSync(smokeVerdictPath(hash))) return
  if (process.env.CI)
    throw new Error(
      `No smoke verdict for the tool surface ${hash.slice(0, 12)} of this checkout, and CI does not run the smoke tier. Run factory check on an agent host: the check runs the tier there (at most $3 of model spend, once for each tool surface).`,
    )
  for (const variable of [
    "HYPERDX_ACCESS_KEY",
    "HYPERDX_CF_ACCESS_CLIENT_ID",
    "HYPERDX_CF_ACCESS_CLIENT_SECRET",
  ])
    if (!process.env[variable])
      throw new Error(
        `The smoke tier needs ${variable}: the recorder reads the server spans of each run from HyperDX, and without them each run is invalid. Set the HyperDX values of an agent host (ops/observability/USING.md, "Agent hosts").`,
      )
  if (!process.env.ORGBENCH_SMOKE_MCP_URL) {
    const status = spawnSync(stack(), ["status"], { encoding: "utf8" })
    if (status.error || status.status !== 0)
      throw new Error(
        `The smoke tier runs the tools of this checkout on the bench stack of this host, and the stack is not ready: ${(status.stderr || status.error?.message || "").trim()}`,
      )
  }
  const venv = join(bench(), "venv")
  const steps = [
    ...(existsSync(benchPython()) ? [] : [["venv", "--python", "3.13", venv]]),
    [
      "pip",
      "sync",
      "--python",
      benchPython(),
      "--require-hashes",
      join(root, "apps/backend/evals/bench/requirements.txt"),
    ],
  ]
  for (const args of steps) {
    const cause = quietly("uv", args)
    if (cause)
      throw new Error(
        `uv ${args.join(" ")} failed (${cause}). Install uv, then run the check again: it makes the Harbor environment of the smoke tier in ${venv}.`,
      )
  }
}

// A key of the host for the smoke tier: the environment variable, else the
// login keychain item. The runner reads it at run time, and only run.py gets
// it, in its environment: not in an argument, a log or a file.
function hostKey(variable, item, account) {
  if (process.env[variable]) return process.env[variable]
  try {
    if (!item) throw new Error()
    return execFileSync(
      "security",
      [
        "find-generic-password",
        "-s",
        item,
        ...(account ? ["-a", account] : []),
        "-w",
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim()
  } catch {
    throw new Error(
      item
        ? `The smoke tier needs ${variable} or the login keychain item ${item}${account ? ` of ${account}` : ""}: run apps/backend/evals/bench/stack.sh up, which makes it.`
        : `The smoke tier needs ${variable}: a key of the stack of ORGBENCH_SMOKE_MCP_URL (mint-key.ts), not the key of production.`,
    )
  }
}

// Takes the lock of the smoke run of a surface: a file with the process id,
// made with an exclusive create, so that only one process gets it. A lock of
// a process that stopped is taken over through a second exclusive file, so
// that only one process removes it.
function lockSmoke(lock, hash) {
  const busy = (owner) =>
    new Error(
      `Another smoke run of the tool surface ${hash.slice(0, 12)} runs (process ${owner}). Run the check again when it ends: it then reads that verdict.`,
    )
  const alive = (owner) => {
    try {
      process.kill(owner, 0)
      return true
    } catch {
      return false
    }
  }
  for (;;) {
    try {
      writeFileSync(lock, `${process.pid}\n`, { flag: "wx" })
      return
    } catch {}
    let owner
    try {
      owner = Number(readFileSync(lock, "utf8"))
    } catch {
      continue
    }
    if (alive(owner)) throw busy(owner)
    const takeover = `${lock}.takeover`
    try {
      writeFileSync(takeover, `${process.pid}\n`, { flag: "wx" })
    } catch {
      throw new Error(
        `Another check takes over the lock of a stopped smoke run of the tool surface ${hash.slice(0, 12)}. Run the check again; if it fails again, remove ${takeover}.`,
      )
    }
    try {
      // Remove the lock only when it is still the lock of the stopped run.
      if (Number(readFileSync(lock, "utf8")) === owner) rmSync(lock)
    } catch {
    } finally {
      rmSync(takeover, { force: true })
    }
  }
}

// Runs the smoke tier of run.py for the tool surface of the checkout, once
// at a time for each surface: a second check of the same surface (another
// worktree) fails and does not spend. run.py writes the verdict, except when
// the cap stopped it or an infrastructure error remained. The model key is
// the key of `factory eval`. The MCP of the CTX arm serves the tools of this
// checkout: the backend of the checkout on the bench stack, with the org key
// of that stack, or the stack that ORGBENCH_SMOKE_MCP_URL names, with its key
// in ORGBENCH_API_KEY. run.py gives each key only to its sidecar (the model
// gateway, the MCP proxy), never to the agent. Returns null on exit 0, else
// the cause.
function runSmokeTier(hash) {
  const {
    ORGBENCH_SMOKE_MCP_URL: url,
    ORGBENCH_SMOKE_TELEMETRY_ENV: telemetryEnv,
  } = process.env
  if (url && !telemetryEnv)
    throw new Error(
      "ORGBENCH_SMOKE_MCP_URL needs ORGBENCH_SMOKE_TELEMETRY_ENV, the DeploymentEnvironment of that stack (local-<name>).",
    )
  const lock = join(bench(), "smoke", `${hash}.lock`)
  mkdirSync(dirname(lock), { recursive: true })
  lockSmoke(lock, hash)
  let started = false
  try {
    // The run that held the lock may have written the verdict.
    if (existsSync(smokeVerdictPath(hash))) return null
    const model = hostKey("MODEL_PROVIDER_API_KEY", "factory-model-provider")
    let target = { mcpUrl: url, telemetryEnv }
    let key
    if (url) key = hostKey("ORGBENCH_API_KEY")
    else {
      // The org of the twin of the smoke tier (run.py --twin: zulip-v1).
      const { ctxOrg } = JSON.parse(
        readFileSync(join(root, "apps/backend/evals/bench/arms.json"), "utf8"),
      ).twins["zulip-v1"]
      key = hostKey("ORGBENCH_API_KEY", "orgbench-local-api-key", ctxOrg)
      const start = spawnSync(stack(), ["backend", "start", root], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", 2],
      })
      // A start that fails stops its own backend; a backend of another
      // checkout that runs stays.
      if (start.error || start.status !== 0)
        return `the bench stack did not start the backend of this checkout: ${start.error?.message ?? `exit ${start.status}`}`
      started = true
      target = JSON.parse(start.stdout)
    }
    const colima = join(homedir(), ".colima", "default", "docker.sock")
    return quietly(
      benchPython(),
      [
        "evals/bench/run.py",
        "--tier",
        "smoke",
        "--out",
        join(bench(), "runs", `smoke-${hash.slice(0, 12)}`),
        "--mcp-url",
        target.mcpUrl,
        "--telemetry-env",
        target.telemetryEnv,
      ],
      {
        cwd: join(root, "apps/backend"),
        timeout: 3_600_000,
        env: {
          ...process.env,
          ...(!process.env.DOCKER_HOST &&
            existsSync(colima) && { DOCKER_HOST: `unix://${colima}` }),
          ANTHROPIC_BASE_URL:
            process.env.ORGBENCH_MODEL_BASE_URL ?? "https://openrouter.ai/api",
          ANTHROPIC_AUTH_TOKEN: model,
          CTXPIPE_API_KEY: key,
        },
      },
    )
  } finally {
    if (started) quietly(stack(), ["backend", "stop"])
    rmSync(lock, { force: true })
  }
}

// Runs the smoke check: the verdict of the smoke tier for the tool surface
// of the checkout. Without a verdict, it runs the tier first (prepareSmoke
// refuses that in CI).
export function runEvals(checks) {
  return {
    records: checks.map(({ id }) => {
      const hash = surfaceHash()
      const path = smokeVerdictPath(hash)
      const started = Date.now()
      const stored = existsSync(path)
      const runCause = stored ? null : runSmokeTier(hash)
      const durationMs = Date.now() - started
      if (!existsSync(path))
        return {
          id,
          status: "failed",
          durationMs,
          cases: [],
          message: `The smoke tier wrote no verdict for the tool surface ${hash.slice(0, 12)} (${runCause ?? "exit 0"}): the cap stopped it, an infrastructure error remained, or it refused the MCP. Its output is in the log of this check.`,
        }
      const verdict = JSON.parse(readFileSync(path, "utf8"))
      const numbers = Object.entries(verdict.numbers ?? {})
        .map(([name, value]) => `${name} ${value}`)
        .join(", ")
      return {
        id,
        status: verdict.pass ? "passed" : "failed",
        durationMs,
        cases: [],
        message: `Smoke tier for the tool surface ${hash.slice(0, 12)}${stored ? " (stored verdict, no run)" : " (run now)"}: ${verdict.pass ? "pass" : `fail (${verdict.reasons.join("; ")})`}; ${numbers}; MCP ${verdict.mcpUrl}; run folder ${verdict.runFolder}`,
      }
    }),
  }
}

// `evals.mjs surface [<ref>]`: the hash and the files of the tool surface of
// the checkout, or of a revision (run.py compares it with origin/main).
if (
  process.argv[1] === fileURLToPath(import.meta.url) &&
  process.argv[2] === "surface"
) {
  const found = surface(process.argv[3])
  process.stdout.write(
    `${JSON.stringify({ hash: surfaceHash(found), files: found.files })}\n`,
  )
}
