import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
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

// The `bench-smoke` prerequisite: the smoke tier has a verdict for the tool
// surface of this checkout, or this host can run the tier. CI never runs it:
// a paid run is only for an agent host.
export function prepareSmoke() {
  const hash = surfaceHash()
  if (existsSync(smokeVerdictPath(hash))) return
  if (process.env.CI)
    throw new Error(
      `No smoke verdict for the tool surface ${hash.slice(0, 12)} of this checkout, and CI does not run the smoke tier. Run factory check on an agent host: the check runs the tier there (at most $3 of model spend, once for each tool surface).`,
    )
  if (existsSync(benchPython())) return
  const venv = join(bench(), "venv")
  for (const args of [
    ["venv", "--python", "3.13", venv],
    [
      "pip",
      "install",
      "--python",
      benchPython(),
      "--require-hashes",
      "-r",
      join(root, "apps/backend/evals/bench/requirements.txt"),
    ],
  ]) {
    const result = spawnSync("uv", args, { stdio: ["ignore", 2, 2] })
    if (result.error || result.status !== 0)
      throw new Error(
        `uv ${args.join(" ")} failed (${result.error?.message ?? `exit ${result.status}`}). Install uv, then run the check again: it makes the Harbor environment of the smoke tier in ${venv}.`,
      )
  }
}

// A key of the host for the smoke tier: the environment variable, else the
// login keychain item. The runner reads it at run time, and only run.py gets
// it, in its environment: not in an argument, a log or a file.
function hostKey(variable, item) {
  if (process.env[variable]) return process.env[variable]
  try {
    return execFileSync("security", ["find-generic-password", "-s", item, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    throw new Error(
      `The smoke tier needs ${variable} or the login keychain item ${item}. Store the key once: security add-generic-password -s ${item} -a "$USER" -w`,
    )
  }
}

// Runs the smoke tier of run.py for the tool surface of the checkout. It
// writes the verdict, except when the cap stopped it or an infrastructure
// error remained. The model key is the key of `factory eval`; the bench key
// is the read-scope key of the bench org. run.py gives each key only to its
// sidecar (the model gateway, the MCP proxy), never to the agent.
function runSmokeTier(hash) {
  // The MCP of the CTX arm: production, which serves the tool surface of
  // main, or the local stack of this checkout that the host names.
  const { ORGBENCH_SMOKE_MCP_URL: url, ORGBENCH_SMOKE_TELEMETRY_ENV: env } =
    process.env
  if (url && !env)
    throw new Error(
      "ORGBENCH_SMOKE_MCP_URL needs ORGBENCH_SMOKE_TELEMETRY_ENV, the DeploymentEnvironment of that stack (local-<name>).",
    )
  const stack = url ? ["--mcp-url", url, "--telemetry-env", env] : []
  const colima = join(homedir(), ".colima", "default", "docker.sock")
  const result = spawnSync(
    benchPython(),
    [
      "evals/bench/run.py",
      "--tier",
      "smoke",
      "--out",
      join(bench(), "runs", `smoke-${hash.slice(0, 12)}`),
      ...stack,
    ],
    {
      cwd: join(root, "apps/backend"),
      // The output of run.py goes to stderr: stdout of the runner carries
      // only result records.
      stdio: ["ignore", 2, 2],
      timeout: 3_600_000,
      env: {
        ...process.env,
        ...(!process.env.DOCKER_HOST &&
          existsSync(colima) && { DOCKER_HOST: `unix://${colima}` }),
        ANTHROPIC_BASE_URL:
          process.env.ORGBENCH_MODEL_BASE_URL ?? "https://openrouter.ai/api",
        ANTHROPIC_AUTH_TOKEN: hostKey(
          "MODEL_PROVIDER_API_KEY",
          "factory-model-provider",
        ),
        CTXPIPE_API_KEY: hostKey("ORGBENCH_API_KEY", "orgbench-api-key"),
      },
    },
  )
  return result.error?.message ?? `exit ${result.status}`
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
      const ran = existsSync(path) ? undefined : runSmokeTier(hash)
      const durationMs = Date.now() - started
      if (!existsSync(path))
        return {
          id,
          status: "failed",
          durationMs,
          cases: [],
          message: `The smoke tier wrote no verdict for the tool surface ${hash.slice(0, 12)} (${ran}): the cap stopped it, an infrastructure error remained, or it refused the MCP. Its output is in the log of this check.`,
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
        message: `Smoke tier for the tool surface ${hash.slice(0, 12)}${ran ? " (run now)" : " (stored verdict, no run)"}: ${verdict.pass ? "pass" : `fail (${verdict.reasons.join("; ")})`}; ${numbers}; MCP ${verdict.mcpUrl}; run folder ${verdict.runFolder}`,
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
