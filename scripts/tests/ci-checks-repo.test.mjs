import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"

import { parse as parseYaml } from "yaml"

import { markPortable } from "../checks/families.mjs"
import { decideMode, fullRunResults, stepResults } from "../checks/gate.mjs"
import { jobPlans, placeOf } from "../checks/plan.mjs"
import { prerequisites, withNeeds } from "../checks/prerequisites.mjs"
import { listProjects, projectCommands } from "../checks/projects.mjs"
import { laneRunnerInputs, runnerFiles } from "../checks/runner-inputs.mjs"
import { runsInOf } from "../checks/shard.mjs"
import { uiBundledImports } from "../checks/ui-bundled-imports.mjs"
import { images, uncoveredSources } from "../ci/deploy-images.mjs"
import { vitestCommand } from "../ci/vitest-launch.mjs"

// The tests of the check manifest and runner that read the whole repository:
// the manifest of all apps and packages (each test file, story and baseline,
// and the UI image inputs from the imports of each UI file), or the runner on
// real test files of the apps. Their check has `apps/**` and `packages/**` as
// inputs. ci-checks.test.mjs has the tests that read none of these files, so a
// change to an app does not select it.

const root = fileURLToPath(new URL("../../", import.meta.url))
// True when a change to `path` matches `input`: a plain path, or a directory
// with `/**` at the end (the input forms of a check).
const matchesInput = (input, path) =>
  input.endsWith("/**") ? path.startsWith(input.slice(0, -2)) : input === path
const records = (result) =>
  result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
const script = (name) => join(root, "scripts/checks", name)
const schema = (name) =>
  JSON.parse(readFileSync(script(`schema/${name}.v1.schema.json`), "utf8"))
const node = (args, input) =>
  spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    input,
    maxBuffer: 64 * 1024 * 1024,
  })

// Covers the JSON Schema keywords that the committed schemas use.
const validate = (value, rule, document, path = "$") => {
  if (rule.$ref)
    return validate(
      value,
      document.$defs[rule.$ref.replace("#/$defs/", "")],
      document,
      path,
    )
  if ("const" in rule) assert.equal(value, rule.const, path)
  if (rule.enum) assert.ok(rule.enum.includes(value), `${path}: ${value}`)
  if (rule.type === "string") assert.equal(typeof value, "string", path)
  if (rule.type === "integer") assert.ok(Number.isInteger(value), path)
  if (rule.type === "number") assert.equal(typeof value, "number", path)
  if (rule.type === "boolean") assert.equal(typeof value, "boolean", path)
  if (rule.minimum !== undefined) assert.ok(value >= rule.minimum, path)
  if (rule.pattern) assert.match(value, new RegExp(rule.pattern), path)
  if (rule.type === "array") {
    assert.ok(Array.isArray(value), path)
    if (rule.uniqueItems)
      assert.equal(new Set(value).size, value.length, `${path}: duplicates`)
    if (rule.minItems !== undefined)
      assert.ok(value.length >= rule.minItems, path)
    if (rule.maxItems !== undefined)
      assert.ok(value.length <= rule.maxItems, path)
    for (const [index, item] of value.entries())
      validate(item, rule.items, document, `${path}[${index}]`)
  }
  if (rule.type === "object") {
    assert.equal(typeof value, "object", path)
    for (const key of rule.required ?? [])
      assert.ok(key in value, `${path}.${key}`)
    for (const [key, item] of Object.entries(value)) {
      const child = rule.properties?.[key] ?? rule.additionalProperties
      assert.ok(typeof child === "object", `${path}: unexpected ${key}`)
      validate(item, child, document, `${path}.${key}`)
    }
  }
}

test("the manifest matches its schema and lists each check of each family", async () => {
  const result = node([script("list.mjs")])
  assert.equal(result.status, 0, result.stderr)
  const manifest = JSON.parse(result.stdout)
  const document = schema("manifest")
  validate(manifest, document, document)
  const ids = manifest.checks.map(({ id }) => id)
  assert.equal(new Set(ids).size, ids.length)
  for (const lane of [
    "backend",
    "contracts",
    "ui",
    "cli",
    "aws-cdk",
    "visual-review",
    "orgbench",
  ]) {
    const inventory = node([
      join(root, "scripts/ci/test-suite.mjs"),
      lane,
      "--list",
    ])
    assert.equal(inventory.status, 0, inventory.stderr)
    const files = manifest.checks.filter(
      (check) => check.family === "vitest" && check.lane === lane,
    )
    assert.equal(files.length, JSON.parse(inventory.stdout).length, lane)
  }
  const { prerequisites } = await import("../checks/prerequisites.mjs")
  for (const check of manifest.checks) {
    // A Storybook story and an eval case are cases of their file.
    assert.equal(
      check.id.split("#")[0],
      `${check.family}:${check.lane}:${check.file}`,
    )
    assert.equal(
      check.id.includes("#"),
      check.family === "storybook" || check.family === "eval",
      check.id,
    )
    assert.ok(existsSync(join(root, check.file)), check.file)
    assert.ok(existsSync(join(root, check.root)), check.root)
    assert.ok(check.file.startsWith(check.root), check.file)
    // A Cargo file above a package is an input before it exists: adding one
    // must select the Rust checks (projects.mjs).
    const rust = check.family === "cargo" || check.lane === "cargo-lock-age"
    for (const input of check.inputs)
      assert.ok(
        (rust &&
          /(^|\/)(\.cargo\/\*\*|Cargo\.toml|Cargo\.lock)$/.test(input)) ||
          existsSync(join(root, input.replace(/\/\*\*$/, ""))),
        `${check.lane}: ${input}`,
      )
    for (const name of check.prerequisites ?? [])
      assert.ok(prerequisites[name], `${check.id}: prerequisite ${name}`)
  }
  // Each family lists itself; each project of projects.json has a typecheck.
  const count = (family, lane) =>
    manifest.checks.filter(
      (check) => check.family === family && (!lane || check.lane === lane),
    ).length
  const projects = JSON.parse(
    readFileSync(join(root, "scripts/ci/projects.json"), "utf8"),
  )
  assert.equal(count("typecheck"), projects.length)
  // The projects that import the repo-root shared/ directory read it.
  for (const lane of ["backend", "codesearch", "ui"])
    assert.ok(
      manifest.checks
        .find((check) => check.family === "typecheck" && check.lane === lane)
        .inputs.includes("shared/**"),
      lane,
    )
  assert.equal(count("lint"), 3)
  assert.ok(count("policy") >= 8)
  assert.equal(count("vitest", "latency"), 1)
  assert.equal(count("vitest", "upgrade"), 1)
  assert.ok(count("storybook", "required") > 0)
  assert.ok(count("storybook", "plays") > 0)
  // Each committed baseline is the own input of exactly one visual check, and
  // each own input is a committed baseline: the names of
  // scripts/checks/visual.mjs and of the compare engine agree.
  const owned = manifest.checks
    .filter((check) => check.lane === "visual")
    .flatMap((check) => check.ownInputs)
  const baselines = spawnSync("git", ["ls-files", "*.screenshot.png"], {
    cwd: root,
    encoding: "utf8",
  })
    .stdout.split("\n")
    .filter(Boolean)
  assert.ok(baselines.length > 0)
  assert.deepEqual(owned.toSorted(), baselines.toSorted())
  for (const check of manifest.checks)
    assert.equal(
      check.selectAll ?? false,
      check.lane === "visual",
      `${check.id}: selectAll`,
    )
  // Only the CI job upgrade-from-previous-release makes the checkout of the
  // previous release, so a host leaves the upgrade check to CI.
  for (const check of manifest.checks)
    assert.equal(
      check.ciOnly ?? false,
      check.lane === "upgrade",
      `${check.id}: ciOnly`,
    )
  // An expensive check states its intent in under about 40 words. A check
  // that calls a model or a wall clock is stochastic; a check that reads
  // remote state is not cacheable.
  for (const check of manifest.checks) {
    const expensive =
      check.lane === "required" ||
      check.lane === "latency" ||
      check.lane === "upgrade" ||
      check.family === "build" ||
      check.family === "eval"
    if (expensive) {
      assert.ok(check.intent, `${check.id} has no intent`)
      assert.ok(
        check.intent.split(/\s+/).length <= 45,
        `${check.id}: long intent`,
      )
    }
    assert.equal(
      check.stochastic ?? false,
      check.lane === "latency" || check.family === "eval",
      check.id,
    )
    // release-assets-age reads the current release assets of GitHub.
    assert.equal(
      check.cacheable ?? true,
      check.lane !== "release-assets-age",
      check.id,
    )
  }
  // The ADR check reads only the decisions directory and its own script, not
  // the git diff, so a change outside them keeps its key.
  const adr = manifest.checks.find((check) => check.lane === "adr")
  assert.ok(adr.inputs.includes(".ai/memory/decisions/**"))
  assert.ok(
    adr.inputs.every(
      (input) => !input.startsWith("scripts/ci/") || input === adr.file,
    ),
    adr.inputs.join(", "),
  )
  assert.ok(manifest.checks.some((check) => check.lane === "codesearch"))
  assert.ok(manifest.checks.some((check) => check.lane === "codesearch-bun"))
  // A cache key hashes a `value` variable, and holds only set or unset for a
  // `presence` variable.
  const env = (lane) =>
    manifest.checks.find(
      (check) => check.family === "vitest" && check.lane === lane,
    ).env
  const mode = (lane, name) =>
    env(lane).find((item) => item.name === name)?.mode
  assert.equal(mode("backend", "MODEL_PROVIDER"), "value")
  assert.equal(mode("backend", "GITHUB_TOKEN"), "presence")
  assert.equal(mode("backend", "AUTH_BASE_URL"), "presence")
  assert.equal(env("ui"), undefined)
})

test("the runner runs exactly the given ids and writes one schema result for each", () => {
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-checks-"))
  try {
    const known = "vitest:ui:apps/ui/src/components/onboarding/org-name.test.ts"
    const ids = join(directory, "ids.txt")
    const input = `${known}\nvitest:ui:apps/ui/src/missing.test.ts\n${known}\n`
    const result = node([script("run.mjs")], input)
    // An unknown id is an error, so the run fails.
    assert.equal(result.status, 1, result.stderr)
    const records = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    const document = schema("result")
    for (const record of records) validate(record, document, document)
    assert.ok(records.every((record) => record.schemaVersion === 1))
    assert.deepEqual(
      records.map(({ id, status }) => [id, status]).sort(),
      [
        ["vitest:ui:apps/ui/src/missing.test.ts", "error"],
        [known, "passed"],
      ].sort(),
    )
    const passed = records.find(({ id }) => id === known)
    assert.ok(passed.cases.length > 0)
    assert.ok(existsSync(join(root, passed.log)))
    assert.equal(node([script("run.mjs"), ids, "extra"]).status, 1)
    const none = node([script("run.mjs")], "\n\n")
    assert.equal(none.status, 1)
    assert.match(none.stderr, /no check ids given/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("the runner sets the time zone and the locale of each check", () => {
  // A check of the ui lane that fails unless the runner set TZ and LANG.
  const name = `host-pins-${process.pid}.test.ts`
  const file = join(root, "apps/ui/src", name)
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-checks-"))
  try {
    writeFileSync(
      file,
      `import { expect, it } from "vitest"
it("runs in UTC with the C.UTF-8 locale", () => {
  expect(process.env.TZ).toBe("UTC")
  expect(process.env.LANG).toBe("C.UTF-8")
  expect(process.env.LC_ALL).toBe("C.UTF-8")
  expect(new Date(0).getHours()).toBe(0)
})
`,
    )
    const check = {
      id: `vitest:ui:apps/ui/src/${name}`,
      family: "vitest",
      lane: "ui",
      root: "apps/ui",
      file: `apps/ui/src/${name}`,
      inputs: [],
      runtime: "node",
    }
    const manifest = join(directory, "manifest.json")
    writeFileSync(
      manifest,
      JSON.stringify({ schemaVersion: 1, checks: [check] }),
    )
    const result = spawnSync(
      process.execPath,
      [script("run.mjs"), "--manifest", manifest],
      {
        cwd: root,
        encoding: "utf8",
        input: `${check.id}\n`,
        env: {
          ...process.env,
          TZ: "Pacific/Auckland",
          LANG: "de_DE.UTF-8",
          LC_ALL: "de_DE.UTF-8",
        },
      },
    )
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(JSON.parse(result.stdout).status, "passed")
    // The CI test jobs start Vitest through the same launcher.
    const launch = vitestCommand(
      { name: "ui", directory: "apps/ui", runtime: "node" },
      root,
      [],
      join(directory, "report.json"),
    )
    assert.deepEqual(
      [launch.env.TZ, launch.env.LANG, launch.env.LC_ALL],
      ["UTC", "C.UTF-8", "C.UTF-8"],
    )
  } finally {
    rmSync(file, { force: true })
    rmSync(directory, { recursive: true, force: true })
  }
})

test("a host cap of Vitest workers does not run the files of a serial lane in parallel", () => {
  // factory check sets VITEST_MAX_WORKERS to the CPUs of a host slot. The
  // backend lanes share one database and set `fileParallelism: false`.
  const directory = mkdtempSync(join(root, "apps/ui/.serial-lane-"))
  const saved = process.env.VITEST_MAX_WORKERS
  try {
    writeFileSync(
      join(directory, "vitest.config.mjs"),
      `import { defineConfig } from "vitest/config"
export default defineConfig({
  root: import.meta.dirname,
  test: { fileParallelism: false, include: ["*.test.mjs"] },
})
`,
    )
    // Vitest gives each worker a pool id from 1 to the worker count. With
    // more than one worker, the two files start at the same time, and one
    // of them gets pool id 2.
    for (const name of ["a", "b"])
      writeFileSync(
        join(directory, `${name}.test.mjs`),
        `import { expect, it } from "vitest"
it("runs in the only worker", () => {
  expect(process.env.VITEST_POOL_ID).toBe("1")
})
`,
      )
    process.env.VITEST_MAX_WORKERS = "4"
    const launch = vitestCommand(
      {
        name: "serial",
        directory: relative(root, directory),
        runtime: "node",
        config: "vitest.config.mjs",
      },
      root,
      [],
      join(directory, "report.json"),
    )
    const result = spawnSync(launch.command, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      encoding: "utf8",
    })
    assert.equal(result.status, 0, result.stdout + result.stderr)
  } finally {
    if (saved === undefined) delete process.env.VITEST_MAX_WORKERS
    else process.env.VITEST_MAX_WORKERS = saved
    rmSync(directory, { recursive: true, force: true })
  }
})

test("the OrgBench smoke check is selected only by the files of the MCP tool surface", () => {
  const result = node([script("list.mjs")])
  assert.equal(result.status, 0, result.stderr)
  const { checks } = JSON.parse(result.stdout)
  // The checks with the path guard: the only eval check, the release test
  // on AWS, which only the changelog of a release selects, the pyrefly
  // accuracy harness, which needs Docker and large checkouts on a host,
  // the parity harness of scip-tsrs, which only the indexer and its
  // harness select, and the Codex judge canary, which needs a Codex login.
  const guarded = checks.filter((check) => check.selectBy)
  assert.deepEqual(guarded.map(({ id }) => id).sort(), [
    "build:codex-judge-canary:packages/cli/test/memory/judge-codex.canary.ts",
    "build:pyrefly-accuracy:apps/codesearch/src/scipAccuracy/harness.ts",
    "build:scip-tsrs-parity:packages/scip-tsrs/bench/run.sh",
    "build:selfhost-release:packages/aws-cdk/CHANGELOG.md",
    "eval:bench:packages/orgbench/runner/tiers.json#smoke",
  ])
  const evals = checks.filter((check) => check.family === "eval")
  assert.deepEqual(
    evals,
    guarded.filter((check) => check.family === "eval"),
  )
  const [smoke] = evals
  assert.equal(smoke.selectBy, "inputs")
  assert.equal(smoke.stochastic, true)
  // Its inputs are exactly the code files of the tool surface, with no test
  // and no file outside the surface, and the folder of the agent guidance.
  const tracked = spawnSync(
    "git",
    [
      "ls-files",
      "apps/backend/src/mcp",
      "plugins/ctxpipe",
      "packages/orgbench/runner",
    ],
    { cwd: root, encoding: "utf8" },
  )
    .stdout.split("\n")
    .filter(Boolean)
  const code = tracked.filter(
    (path) =>
      (path === "apps/backend/src/mcp/tools.ts" ||
        /^apps\/backend\/src\/mcp\/(tools|framework)\//.test(path)) &&
      !/\.(test|latency|intent)\./.test(path),
  )
  assert.deepEqual(smoke.inputs, [
    ...code.toSorted(),
    "plugins/ctxpipe/skills/**",
  ])
  const selects = (path) =>
    smoke.inputs.some((input) => matchesInput(input, path))
  // A tool descriptor (name, description, input schema) and the agent
  // guidance select it.
  for (const path of [
    "apps/backend/src/mcp/tools/search-knowledge.ts",
    "apps/backend/src/mcp/framework/tool-registry.ts",
    "apps/backend/src/mcp/framework/schemas.ts",
    "plugins/ctxpipe/skills/ctxpipe-context/SKILL.md",
    // A new skill, or a deleted one.
    "plugins/ctxpipe/skills/ctxpipe-review/SKILL.md",
  ])
    assert.ok(selects(path), path)
  // No other change selects it: a test of a tool, the transport, the bench
  // harness and its tiers, the plugin config, a backend service.
  for (const path of [
    "apps/backend/src/mcp/tools/follow-links.test.ts",
    "apps/backend/src/mcp/tools/follow-links.latency.ts",
    "apps/backend/src/mcp/transport.ts",
    "packages/orgbench/runner/run.py",
    "packages/orgbench/runner/tiers.json",
    "plugins/ctxpipe/.mcp.json",
    "apps/backend/src/server.ts",
    "scripts/checks/evals.mjs",
  ])
    assert.ok(!selects(path), path)
})

// A stand-in for `harbor run --config FILE --yes`: it starts no container
// and makes no model call. It writes the files of a run that record.py reads,
// with the span of the tool call and a later log record in the span files of
// the bench stack, and logs the keys that it got from run.py.
const standInHarbor = `#!/usr/bin/env python3
import json, os, sys, time
from pathlib import Path
config = json.loads(Path(sys.argv[sys.argv.index("--config") + 1]).read_text())
trial = Path(config["jobs_dir"]) / config["job_name"] / "trial-1"
(trial / "agent").mkdir(parents=True, exist_ok=True)
(trial / "verifier").mkdir(parents=True, exist_ok=True)
call = {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "t1", "name": "mcp__ctxpipe__search_knowledge", "input": {"query": "q"}}]}}
answer = {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "a hit"}]}}
result = {"type": "result", "subtype": "success", "is_error": False, "num_turns": 1, "duration_ms": 1000, "total_cost_usd": 0.0, "usage": {"input_tokens": 0, "output_tokens": 0}, "result": "stand-in"}
(trial / "agent" / "claude-code.txt").write_text("\\n".join(json.dumps(e) for e in (call, answer, result)) + "\\n")
(trial / "verifier" / "reward.txt").write_text("1.0\\n")
(trial / "result.json").write_text("{}\\n")
for name, body in (("MODEL_GATEWAY_OUT", {"usd": 0.0, "requests": 0, "refused": 0}), ("MCP_PROXY_OUT", {"toolCalls": 1, "toolCallsAnswered": 1, "statuses": {"200": 1}})):
    Path(os.environ[name]).mkdir(parents=True, exist_ok=True)
    (Path(os.environ[name]) / ("spend.json" if name == "MODEL_GATEWAY_OUT" else "calls.json")).write_text(json.dumps(body))
span = {"traceId": "a" * 32, "name": "mcp.tool search_knowledge", "attributes": [{"key": "ctxpipe.mcp.conversation.id", "value": {"stringValue": config["job_name"]}}, {"key": "ctxpipe.mcp.tool", "value": {"stringValue": "search_knowledge"}}]}
otel = Path(os.environ["HOME"]) / ".cache" / "ctxpipe-bench" / "stack" / "otel"
otel.mkdir(parents=True, exist_ok=True)
with open(otel / "traces.jsonl", "a") as spans:
    spans.write(json.dumps({"resourceSpans": [{"scopeSpans": [{"spans": [span]}]}]}) + "\\n")
# The log of the snapshot request that run.py sends after the run: the
# recorder waits for a log record after the end of the run.
with open(otel / "logs.jsonl", "a") as logs:
    logs.write(json.dumps({"resourceLogs": [{"resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "backend"}}]}, "scopeLogs": [{"logRecords": [{"timeUnixNano": str(int((time.time() + 60) * 1e9)), "attributes": []}]}]}]}) + "\\n")
keys = {k: os.environ.get(k) for k in ("ANTHROPIC_AUTH_TOKEN", "MODEL_GATEWAY_KEY", "MODEL_GATEWAY_UPSTREAM", "MCP_PROXY_KEY", "MCP_PROXY_UPSTREAM", "CTXPIPE_API_KEY", "MODEL_PROVIDER_API_KEY")}
with open(os.environ["HOME"] + "/harbor.jsonl", "a") as log:
    log.write(json.dumps(keys) + "\\n")
`

// A stand-in for uv: it logs its arguments and changes no Python.
const standInUv = `#!/bin/sh
echo "$*" >> "$HOME/uv.log"
`

// Stand-ins for the environment of the bench stack (stack.sh): Docker, the
// login keychain, curl, Cargo and Bun. Each logs its arguments. Docker answers for a
// stack that is up, hydrated and indexed (the file stack-down in its home:
// one that is not; stack.sh gives Compose no other variable), and
// Bun runs no migration and serves no request: its server only marks itself
// up until it stops.
const standInStackTools = {
  docker: `#!/bin/sh
echo "$*" >> "$HOME/docker.log"
case "$*" in
  *" ps "*) [ -f "$HOME/stack-down" ] || printf 'postgres\\nclickhouse\\ncodesearch\\ngit\\notel\\n' ;;
  "volume inspect"*) echo volume-1 ;;
  *"select last_sha"*) cat "$HOME/stack-sha" ;;
  *last_ingested_hash*) echo "8 8 0" ;;
esac
`,
  security: `#!/bin/sh
case "$*" in
  *orgbench-local-api-key*) echo "org-key-of-the-stack" ;;
  *) echo "keychain-value" ;;
esac
`,
  curl: `#!/bin/sh
case "$*" in
  # ClickHouse of the stack: the copy of a knowledge plane (stack.sh).
  *127.0.0.1:8660*) echo "$*" >> "$HOME/clickhouse.log" ;;
  *) [ -f "$HOME/backend-up" ] ;;
esac
`,
  cargo: `#!/bin/sh
echo "$PWD $*" >> "$HOME/cargo.log"
`,
  bun: `#!/bin/sh
case "$*" in
  *src/server.ts*)
    echo "server $PWD" >> "$HOME/bun.log"
    touch "$HOME/backend-up"
    trap 'rm -f "$HOME/backend-up"; echo stopped >> "$HOME/bun.log"; exit 0' TERM
    while :; do sleep 1; done ;;
  *) echo "$*" >> "$HOME/bun.log" ;;
esac
`,
}

test("the OrgBench smoke check runs the smoke tier on the bench stack when the tool surface has no verdict, and reads the verdict otherwise", async () => {
  const home = mkdtempSync(join(tmpdir(), "smoke-home-"))
  const tools = join(home, "tools")
  mkdirSync(tools)
  writeFileSync(join(tools, "uv"), standInUv, { mode: 0o755 })
  for (const [name, body] of Object.entries(standInStackTools))
    writeFileSync(join(tools, name), body, { mode: 0o755 })
  const bench = join(home, ".cache", "ctxpipe-bench")
  // The bench stack holds the twin of the smoke tier, the org key of its
  // volume, and the code index of its volumes (stack.sh up wrote this state).
  const twin = JSON.parse(
    readFileSync(join(root, "packages/orgbench/runner/arms.json"), "utf8"),
  ).twins["zulip-v2"]
  mkdirSync(join(bench, "stack"), { recursive: true })
  writeFileSync(join(home, "stack-sha"), `${twin.workspaceSha}\n`)
  writeFileSync(
    join(bench, "stack", "state"),
    `hydrated=zulip-v2 ${twin.context.repo} ${twin.workspaceSha} volume-1 volume-1\nkey=${twin.ctxOrg} volume-1\nindexed=${twin.ctxOrg} volume-1 volume-1 volume-1\n`,
  )
  // The Harbor environment of the host: a venv of a Python 3.11 or newer,
  // like the uv venv that evals.mjs makes on a host, and the stand-in harbor
  // in it. run.py starts the
  // harbor next to sys.executable. Only a venv keeps sys.executable in its
  // bin folder: a framework Python (Homebrew) resolves a bare link to its
  // own folder.
  const venv = join(bench, "venv")
  const made = spawnSync("python3", ["-m", "venv", "--without-pip", venv], {
    encoding: "utf8",
  })
  assert.equal(made.status, 0, made.stderr)
  const bin = join(venv, "bin")
  const python = join(bin, "python")
  // The corpus view of the twin (corpus.py): the CTX arm mounts the
  // checkouts of each question from it, so the smoke tier fetches no
  // repository.
  const view = spawnSync(
    python,
    [
      "-c",
      "import json, corpus; print(corpus.view_of(json.load(open('arms.json'))['twins']['zulip-v2'])[0])",
    ],
    {
      cwd: join(root, "packages/orgbench/runner"),
      encoding: "utf8",
      env: { ...process.env, HOME: home },
    },
  ).stdout.trim()
  assert.match(view, /\/corpus\/views\/r\d+-[0-9a-f]{16}$/)
  mkdirSync(view, { recursive: true })
  writeFileSync(join(bin, "harbor"), standInHarbor, { mode: 0o755 })
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^(CI|HYPERDX_|ANTHROPIC_|MODEL_PROVIDER_|ORGBENCH_|CTXPIPE_|OTEL_)/.test(
          name,
        ),
    ),
  )
  const run = (extra = {}) =>
    spawnSync(
      process.execPath,
      [script("run.mjs"), "--logs", join(home, "logs")],
      {
        cwd: root,
        encoding: "utf8",
        input: "eval:bench:packages/orgbench/runner/tiers.json#smoke\n",
        env: {
          ...env,
          HOME: home,
          PATH: `${tools}:${env.PATH}`,
          // No HyperDX value: the recorder reads the spans of the stack
          // from its span files.
          // The keys of the host, and the model endpoint: nothing listens on
          // port 9, so no model request leaves the host.
          MODEL_PROVIDER_API_KEY: "model-key-of-the-host",
          // A variable of the host with the production bench key: the check
          // reads only the keychain item of the stack.
          ORGBENCH_API_KEY: "production-bench-key",
          ORGBENCH_MODEL_BASE_URL: "http://127.0.0.1:9",
          ...extra,
        },
      },
    )
  const harborRuns = () =>
    existsSync(join(home, "harbor.jsonl"))
      ? readFileSync(join(home, "harbor.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : []
  const servers = () =>
    existsSync(join(home, "bun.log"))
      ? readFileSync(join(home, "bun.log"), "utf8")
          .split("\n")
          .filter((line) => /^(server|stopped)/.test(line))
      : []
  try {
    const surface = JSON.parse(node([script("evals.mjs"), "surface"]).stdout)
    assert.match(surface.hash, /^[0-9a-f]{64}$/)
    const verdictPath = join(bench, "smoke", `${surface.hash}.json`)
    // In CI, a missing verdict is a prerequisite error: CI never runs the tier.
    const [inCi] = records(run({ CI: "true" }))
    assert.equal(inCi.status, "error")
    assert.equal(inCi.origin, "prerequisite")
    assert.match(inCi.message, /CI does not run the smoke tier/)
    assert.deepEqual(harborRuns(), [])
    // A bench stack that is not up fails the prerequisite with the command
    // that starts it, and nothing runs.
    writeFileSync(join(home, "stack-down"), "")
    const [stackDown] = records(run())
    rmSync(join(home, "stack-down"))
    assert.equal(stackDown.origin, "prerequisite")
    assert.match(
      stackDown.message,
      /the stack is not ready: stack\.sh: the bench stack is not up \(running: none\); run: apps\/backend\/evals\/bench\/stack\.sh up zulip-v2/,
    )
    assert.deepEqual(harborRuns(), [])
    assert.deepEqual(servers(), [])
    // A lock of a live process: the check fails and spends nothing.
    const lock = join(bench, "smoke", `${surface.hash}.lock`)
    mkdirSync(dirname(lock), { recursive: true })
    writeFileSync(lock, `${process.pid}\n`)
    const [busy] = records(run())
    assert.match(busy.message, /Another smoke run/)
    assert.deepEqual(harborRuns(), [])
    // A lock of a process that stopped is taken over.
    const stopped = spawnSync(
      process.execPath,
      ["-e", "console.log(process.pid)"],
      { encoding: "utf8" },
    ).stdout.trim()
    writeFileSync(lock, `${stopped}\n`)
    // On a host, a missing verdict runs the smoke tier on the backend of this
    // checkout, which the check starts on the stack and stops after the run.
    const [first] = records(run())
    assert.equal(first.status, "passed", first.message)
    assert.match(first.message, /\(run now\): pass/)
    assert.deepEqual(servers(), [
      `server ${join(root, "apps/backend")}`,
      "stopped",
    ])
    assert.ok(!existsSync(join(home, "backend-up")))
    // The backend got the converter of its checkout: its secret scrubber.
    assert.equal(
      readFileSync(join(home, "cargo.log"), "utf8"),
      `${join(root, "apps/backend/converter")} build --release --locked\n`,
    )
    const verdict = JSON.parse(readFileSync(verdictPath, "utf8"))
    assert.equal(verdict.pass, true)
    assert.equal(verdict.numbers.tasksWithZeroMcpCalls, 0)
    assert.equal(verdict.mcpUrl, "http://host.docker.internal:3660/mcp")
    // The Harbor environment got exactly the pinned packages before the run.
    assert.match(
      readFileSync(join(home, "uv.log"), "utf8"),
      /^pip sync --python \S+\/venv\/bin\/python --require-hashes \S+requirements\.txt$/m,
    )
    const runs = harborRuns()
    assert.ok(runs.length > 0)
    for (const keys of runs)
      // Only the sidecars get the keys; Claude Code gets a dummy token.
      assert.deepEqual(keys, {
        ANTHROPIC_AUTH_TOKEN: "model-gateway",
        MODEL_GATEWAY_KEY: "model-key-of-the-host",
        MODEL_GATEWAY_UPSTREAM: "http://127.0.0.1:9",
        MCP_PROXY_KEY: "org-key-of-the-stack",
        MCP_PROXY_UPSTREAM: "http://host.docker.internal:3660/mcp",
        CTXPIPE_API_KEY: null,
        MODEL_PROVIDER_API_KEY: null,
      })
    // With the verdict there, the check reads it and runs nothing.
    const writeVerdict = (fields) =>
      writeFileSync(verdictPath, JSON.stringify({ ...verdict, ...fields }))
    writeVerdict({ pass: true, reasons: [] })
    const [passed] = records(run())
    assert.equal(passed.status, "passed", passed.message)
    assert.match(passed.message, /\(stored verdict, no run\): pass/)
    writeVerdict({ pass: false, reasons: ["2 runs with an own-service error"] })
    const [failed] = records(run({ CI: "true" }))
    assert.equal(failed.status, "failed")
    assert.match(failed.message, /own-service error/)
    assert.equal(harborRuns().length, runs.length)
    assert.equal(servers().length, 2)
    assert.ok(!existsSync(join(bench, "smoke", `${surface.hash}.lock`)))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("the manifest marks exactly the platform-independent checks portable", () => {
  const result = node([script("list.mjs")])
  assert.equal(result.status, 0, result.stderr)
  const { checks } = JSON.parse(result.stdout)
  const lanes = (portable) => [
    ...new Set(
      checks
        .filter((check) => Boolean(check.portable) === portable)
        .map(({ family, lane }) =>
          family === "build"
            ? `build:${lane.split("-")[0]}`
            : `${family}:${lane}`,
        ),
    ),
  ]
  const notPortable = lanes(false).sort()
  assert.deepEqual(
    notPortable,
    [
      // The Codex judge canary runs the codex of the host.
      "build:codex",
      // The pyrefly accuracy harness measures memory and time in a container
      // of the host.
      "build:pyrefly",
      // The parity harness of scip-tsrs runs Linux containers of the CPU of
      // the host.
      "build:scip",
      // Cargo builds native code for the host.
      "cargo:test",
      // The files of the denylist: one contracts file, and the backend
      // fetch test that stops real Git (CTX-1601).
      "vitest:backend",
      "vitest:contracts",
      "vitest:latency",
    ].sort(),
  )
  for (const lane of [
    "vitest:backend",
    "vitest:upgrade",
    "vitest:ui",
    "vitest:cli",
    "vitest:aws-cdk",
    "vitest:visual-review",
    "vitest:orgbench",
    "storybook:required",
    "storybook:plays",
    "storybook:visual",
    "build:package",
  ])
    assert.ok(lanes(true).includes(lane), lane)
  assert.ok(
    lanes(true).every((lane) =>
      /^(vitest|storybook|typecheck|lint|policy|build|eval):/.test(lane),
    ),
  )
  const programs = (lane) =>
    new Set(
      checks
        .filter((check) => check.lane === lane && check.family === "vitest")
        .map((check) => JSON.stringify(check.programs)),
    )
  assert.deepEqual(
    programs("backend"),
    new Set(['["git"]', '["git","ast-grep"]', '["git","bun"]']),
  )
  assert.deepEqual(programs("cli"), new Set(['["git"]', '["git","bash"]']))
  assert.deepEqual(programs("upgrade"), new Set(['["git","zoekt","ast-grep"]']))
  // The contracts lane runs Linux containers: its key holds the platform of
  // the Docker server.
  for (const lane of ["codesearch", "codesearch-bun"])
    assert.deepEqual(programs(lane), new Set(['["container-platform"]']))
  assert.deepEqual(
    programs("contracts"),
    new Set(['["git","bun","zoekt","ast-grep","container-platform"]']),
  )
  // A screenshot is taken in the pinned image of the Docker server.
  assert.deepEqual(
    new Set(
      checks
        .filter((check) => check.lane === "visual")
        .map((check) => JSON.stringify(check.programs)),
    ),
    new Set(['["container-platform"]']),
  )
  // A check that the denylist names is never portable.
  const denied = Object.keys(
    JSON.parse(readFileSync(script("non-portable.json"), "utf8")),
  )
  for (const check of checks.filter(({ id }) => denied.includes(id)))
    assert.equal(check.portable, undefined, check.id)
  const listed = { id: "vitest:ui:a.test.ts", portable: true }
  assert.deepEqual(markPortable([listed], new Set([listed.id])), [
    { id: listed.id },
  ])
  assert.deepEqual(markPortable([listed], new Set()), [listed])
})

test("the manifest lists each prerequisite that a prerequisite needs", () => {
  assert.deepEqual(withNeeds(["chat-sandbox-image", "migrations"]), [
    "chat-sandbox-image",
    "migrations",
    "docker",
    "postgres",
  ])
  assert.deepEqual(withNeeds(["docker", "chat-sandbox-image"]), [
    "docker",
    "chat-sandbox-image",
  ])
  // A selector leaves a Docker lane to CI when Docker does not answer
  // (factory check), so the backend lanes must name Docker.
  const result = node([script("list.mjs")])
  assert.equal(result.status, 0, result.stderr)
  const { checks } = JSON.parse(result.stdout)
  for (const check of checks.filter(
    ({ family, lane }) =>
      family === "vitest" && ["backend", "contracts"].includes(lane),
  ))
    assert.ok(check.prerequisites.includes("docker"), check.id)
  for (const check of checks)
    for (const name of check.prerequisites ?? [])
      for (const need of prerequisites[name]?.needs ?? [])
        assert.ok(check.prerequisites.includes(need), `${check.id}: ${need}`)
})

test("the Storybook build is a cached artifact of the prerequisite that writes it, keyed by files that exist", () => {
  const result = node([script("list.mjs")])
  assert.equal(result.status, 0, result.stderr)
  const { checks, artifacts } = JSON.parse(result.stdout)
  assert.deepEqual(
    artifacts.map(({ name, prerequisite, path }) => ({
      name,
      prerequisite,
      path,
    })),
    [
      {
        name: "storybook",
        prerequisite: "storybook-build",
        path: "apps/ui/storybook-static",
      },
    ],
  )
  // A Storybook check needs the prerequisite, so a run that plays a story
  // can store the build.
  assert.ok(
    checks.some(
      (check) =>
        check.family === "storybook" &&
        check.prerequisites.includes("storybook-build"),
    ),
  )
  for (const input of artifacts[0].inputs)
    assert.ok(existsSync(join(root, input)), input)
})

test("each built program is named by the code that starts it, and its inputs exist", () => {
  // A selector without trace data finds the checks that start a program by a
  // relative string literal that names its output (machines/cli of the
  // factory, src/builds.rs): keep the output the same path as the code names.
  const result = node([script("list.mjs")])
  assert.equal(result.status, 0, result.stderr)
  const { builds } = JSON.parse(result.stdout)
  assert.ok(builds.length >= 1)
  for (const { output, inputs } of builds) {
    for (const input of inputs)
      assert.ok(existsSync(join(root, input.replace(/\/\*\*$/, ""))), input)
    assert.ok(
      inputs.some(
        (input) =>
          input.endsWith("/**") && output.startsWith(input.slice(0, -2)),
      ),
      `${output} is below an input folder`,
    )
    const base = output.split("/").pop()
    const files = spawnSync(
      "git",
      ["grep", "-l", "--fixed-strings", base, "--", "*.ts"],
      {
        cwd: root,
        encoding: "utf8",
      },
    )
      .stdout.split("\n")
      .filter(Boolean)
    const named = files.some((file) =>
      [
        ...readFileSync(join(root, file), "utf8").matchAll(
          /["'`](\.\.?\/[^"'`]+)["'`]/g,
        ),
      ].some(([, literal]) => join(dirname(file), literal) === output),
    )
    assert.ok(named, `no code names ${output} by a relative path`)
  }
})

test("the backend files that start Docker or host tools run in the contracts lane", () => {
  const moved = JSON.parse(
    readFileSync(join(root, "scripts/ci/contracts.json"), "utf8"),
  )["host Docker, zoekt and process environment"]
  assert.ok(moved.length >= 10)
  const backend = JSON.parse(
    node([join(root, "scripts/ci/test-suite.mjs"), "backend", "--list"]).stdout,
  )
  const contracts = JSON.parse(
    node([join(root, "scripts/ci/test-suite.mjs"), "contracts", "--list"])
      .stdout,
  )
  for (const file of moved) {
    assert.ok(!backend.includes(file), file)
    assert.ok(contracts.includes(file), file)
  }
  // No file left in the portable backend lane starts Docker through the
  // TanStack Docker sandbox or a native fixture.
  const starts =
    /from "@tanstack\/ai-sandbox-docker"|native-index-fixture|docker-workspace-base|agent-vault-fixture/
  for (const file of backend) {
    const text = readFileSync(join(root, "apps/backend", file), "utf8")
    const imports = text.match(/^import .*$/gm)?.join("\n") ?? ""
    assert.ok(
      !starts.test(imports) || /DockerHandle/.test(imports),
      `${file} starts Docker; add it to the not portable group of scripts/ci/contracts.json`,
    )
  }
})

test("the runner traces the lines that each case executed", () => {
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-trace-"))
  try {
    const id = "vitest:ui:apps/ui/src/components/onboarding/org-name.test.ts"
    const result = node([script("run.mjs"), "--trace", directory], `${id}\n`)
    assert.equal(result.status, 0, result.stderr)
    const file = join(directory, "trace.json.gz")
    const trace = JSON.parse(gunzipSync(readFileSync(file)).toString("utf8"))
    const document = schema("trace")
    validate(trace, document, document)
    const head = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    })
    assert.equal(trace.commit, head.stdout.trim())
    assert.deepEqual(
      trace.checks.map((check) => check.id),
      [id],
    )
    const cases = new Map(trace.checks[0].cases.map((c) => [c.name, c]))
    const source = "apps/ui/src/components/onboarding/org-name.ts"
    const ran = (name, line) =>
      (cases.get(name)?.lines[source] ?? []).some(
        ([first, last]) => first <= line && line <= last,
      )
    // Module evaluation goes to <collect>: the PERSONAL_MAIL_DOMAINS set.
    assert.ok(ran("<collect>", 59))
    // A case owns the function body that it ran, and not the others.
    const work = "orgNameFromEmail names the organization after a work domain"
    assert.ok(ran(work, 40))
    assert.ok(!ran(work, 23))
    assert.ok(!ran("<collect>", 40))
    // The merge of one trace gives the same checks; a check twice is refused.
    const merged = join(directory, "merged.json.gz")
    const merge = (inputs) =>
      node([script("trace.mjs"), "merge", merged, ...inputs])
    assert.equal(merge([file]).status, 0)
    assert.deepEqual(
      JSON.parse(gunzipSync(readFileSync(merged)).toString("utf8")),
      trace,
    )
    assert.equal(merge([file, file]).status, 1)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("the trace code itself is not traced, also under jsdom", () => {
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-trace-"))
  try {
    const id = "vitest:ui:apps/ui/src/components/ui/Button.test.tsx"
    const result = node([script("run.mjs"), "--trace", directory], `${id}\n`)
    assert.equal(result.status, 0, result.stderr)
    const file = join(directory, "trace.json.gz")
    const trace = JSON.parse(gunzipSync(readFileSync(file)).toString("utf8"))
    const paths = trace.checks[0].cases.flatMap(({ lines }) =>
      Object.keys(lines),
    )
    assert.ok(paths.includes("apps/ui/src/components/ui/Button.tsx"))
    assert.deepEqual(
      paths.filter((path) => path.startsWith("scripts/checks/")),
      [],
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("a broken trace never changes the result of a run", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-trace-"))
  try {
    // A part file that a killed worker cut off is an error of the trace only.
    const parts = join(directory, "parts")
    mkdirSync(parts)
    writeFileSync(join(parts, "a.json"), '{"file": "apps/ui/src/a.ts", "cas')
    const { laneChecks } = await import("../checks/trace.mjs")
    assert.throws(() => laneChecks(parts, "ui"))
    // A trace directory that cannot exist leaves the run and its result lines
    // as they are.
    const id = "vitest:ui:apps/ui/src/components/onboarding/org-name.test.ts"
    const blocked = join(directory, "blocked")
    writeFileSync(blocked, "a file, not a directory")
    const plain = node([script("run.mjs")], `${id}\n`)
    const traced = node([script("run.mjs"), "--trace", blocked], `${id}\n`)
    assert.equal(plain.status, 0, plain.stderr)
    assert.equal(traced.status, plain.status, traced.stderr)
    const status = (result) =>
      result.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .map(({ id, status }) => [id, status])
    assert.deepEqual(status(traced), status(plain))
    assert.match(traced.stderr, /No trace/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("the trace records the lines that a case runs in a Node child process", () => {
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-trace-"))
  try {
    // The CLI tests run the built bin/ctxpipe.js in a child process.
    const id = "vitest:cli:packages/cli/test/argv.test.ts"
    const result = node([script("run.mjs"), "--trace", directory], `${id}\n`)
    assert.equal(result.status, 0, result.stderr)
    const file = join(directory, "trace.json.gz")
    const trace = JSON.parse(gunzipSync(readFileSync(file)).toString("utf8"))
    const document = schema("trace")
    validate(trace, document, document)
    const [check] = trace.checks
    // A child wrote coverage, so `children` is recorded.
    assert.ok(check.recorded.includes("children"))
    assert.ok(
      check.recorded.includes("reads") && check.recorded.includes("dirs"),
    )
    assert.equal(trace.fsRecorded, undefined)
    const help = check.cases.find(({ name }) => name.includes("init --help"))
    // The source map of the build maps the child's lines to the source.
    assert.ok(help.lines["packages/cli/src/cli.ts"]?.length)
    assert.ok(help.lines["packages/cli/bin/ctxpipe.js"]?.length)
    assert.ok(
      !check.cases.find(({ name }) => name === "<collect>").lines[
        "packages/cli/src/cli.ts"
      ],
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("the trace records the files that a case runs in a Bun child process, and the programs that it starts", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-trace-"))
  try {
    // Each fixture case starts child.mjs, which runs known() from known.mjs.
    const fixtures = join(root, "scripts/tests/fixtures/trace-children")
    const parts = join(directory, "parts")
    const vitest = join(root, "apps/backend/node_modules/vitest/vitest.mjs")
    const result = spawnSync(
      process.execPath,
      [vitest, "run", `--reporter=${script("trace-reporter.mjs")}`],
      {
        cwd: fixtures,
        encoding: "utf8",
        env: { ...process.env, CTXPIPE_TRACE_PARTS: parts },
      },
    )
    assert.equal(result.status, 0, result.stdout + result.stderr)
    const { laneChecks } = await import("../checks/trace.mjs")
    const checks = new Map(
      laneChecks(parts, "fixture").map((check) => [
        check.id.split("/").at(-1),
        check,
      ]),
    )
    const document = schema("trace")
    validate(
      {
        schemaVersion: 1,
        commit: "0".repeat(40),
        checks: [...checks.values()],
      },
      document,
      document,
    )
    const known = "scripts/tests/fixtures/trace-children/known.mjs"
    const lines = (file, name) =>
      checks.get(file).cases.find((c) => c.name === name).lines[known]
    // A Node child gives the lines of known() only.
    assert.deepEqual(lines("children.fixture.mjs", "a Node child"), [[1, 5]])
    // A Bun child gives the whole files that it loaded, also when a signal
    // stops it.
    assert.deepEqual(
      lines("children.fixture.mjs", "a Bun child that a signal stops"),
      [[1, 7]],
    )
    assert.ok(checks.get("children.fixture.mjs").recorded.includes("children"))
    // A signal stops a Node child before it writes its coverage: the lines
    // are missing, and the check does not claim `children`.
    assert.equal(
      lines("lost.fixture.mjs", "a Node child that a signal stops"),
      undefined,
    )
    assert.ok(!checks.get("lost.fixture.mjs").recorded.includes("children"))
    // A Bun child with its own `env` cannot load the preload: no `children`,
    // and the other files of the worker keep theirs.
    assert.ok(!checks.get("env.fixture.mjs").recorded.includes("children"))
    // A Node child that outlives its file writes its coverage after the part.
    assert.ok(!checks.get("late.fixture.mjs").recorded.includes("children"))
    // known.mjs runs in a Bun child in one case and in process in another.
    // The Bun file must not change the exact ranges of the in-process case.
    assert.deepEqual(lines("mixed.fixture.mjs", "a Bun child"), [[1, 7]])
    assert.deepEqual(lines("mixed.fixture.mjs", "in process"), [[1, 3]])
    // A case that starts a repo program records it in `execs`. A file whose
    // cases start a Node or Bun child does not claim `execs`: the program
    // that runs in the child is not known.
    const program = checks.get("program.fixture.mjs")
    assert.ok(program.recorded.includes("execs"))
    assert.deepEqual(
      program.cases.find((c) => c.name === "a repo program").execs,
      ["scripts/tests/fixtures/trace-children/program"],
    )
    assert.ok(!checks.get("children.fixture.mjs").recorded.includes("execs"))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("a project check runs its command and records its time in the trace", () => {
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-trace-"))
  try {
    const id = "policy:runners:scripts/ci/check-runners.mjs"
    const result = node([script("run.mjs"), "--trace", directory], `${id}\n`)
    assert.equal(result.status, 0, result.stderr)
    const [record] = records(result)
    const document = schema("result")
    validate(record, document, document)
    assert.equal(record.status, "passed")
    assert.deepEqual(
      record.cases.map(({ name }) => name),
      ["runners"],
    )
    assert.ok(existsSync(join(root, record.log)))
    const file = join(directory, "trace.json.gz")
    const trace = JSON.parse(gunzipSync(readFileSync(file)).toString("utf8"))
    const traceDocument = schema("trace")
    validate(trace, traceDocument, traceDocument)
    assert.deepEqual(trace.checks, [])
    assert.deepEqual(Object.keys(trace.durations), [id])
    // The merge keeps the durations and refuses one check twice.
    const merged = join(directory, "merged.json.gz")
    assert.equal(node([script("trace.mjs"), "merge", merged, file]).status, 0)
    assert.deepEqual(
      JSON.parse(gunzipSync(readFileSync(merged)).toString("utf8")).durations,
      trace.durations,
    )
    assert.equal(
      node([script("trace.mjs"), "merge", merged, file, file]).status,
      1,
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("the browser trace maps page coverage to source lines through the build's source maps", async () => {
  const { encode } = await import("@jridgewell/sourcemap-codec")
  const { browserTrace } = await import("../checks/storybook.mjs")
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-storybook-"))
  try {
    mkdirSync(join(directory, "assets"))
    // A built chunk of two functions on one line, from lines 1 and 2 of a
    // repo file. Only the second one ran.
    const source = "function a(){return 1}function b(){return 2}"
    const original = join(root, "apps/ui/src/components/onboarding/org-name.ts")
    writeFileSync(join(directory, "assets/chunk.js"), source)
    writeFileSync(
      join(directory, "assets/chunk.js.map"),
      JSON.stringify({
        version: 3,
        sources: [original],
        mappings: encode([
          [
            [0, 0, 0, 0],
            [13, 0, 0, 9],
            [22, 0, 1, 0],
            [35, 0, 1, 9],
          ],
        ]),
      }),
    )
    writeFileSync(join(directory, "assets/unmapped.js"), "function c(){}")
    const story = {
      id: "onboarding--org-name",
      importPath: "./src/components/onboarding/org-name.stories.tsx",
      exportName: "OrgName",
      tags: ["play-fn"],
    }
    const entry = (path, text, ranges) => ({
      url: `http://127.0.0.1:6006${path}`,
      source: text,
      functions: [{ ranges }],
    })
    const tracer = browserTrace(directory)
    const ran = entry("/assets/chunk.js", source, [
      { startOffset: 0, endOffset: source.length, count: 1 },
      { startOffset: 0, endOffset: 22, count: 0 },
    ])
    const record = tracer.check(story, 12, [ran], ["GET */api/v1/x"])
    const document = schema("trace")
    validate(
      { schemaVersion: 1, commit: "0".repeat(40), checks: [record] },
      document,
      document,
    )
    assert.equal(
      record.id,
      "storybook:plays:apps/ui/src/components/onboarding/org-name.stories.tsx#onboarding--org-name",
    )
    assert.deepEqual(record.recorded, ["browser", "mocks"])
    assert.deepEqual(record.cases[0].lines, {
      "apps/ui/src/components/onboarding/org-name.ts": [[2, 2]],
    })
    assert.deepEqual(record.cases[0].mocks, ["GET */api/v1/x"])
    // A built chunk without a map is a gap: no `browser`. A page that did
    // not expose its MSW handlers records no `mocks`.
    const gap = tracer.check(
      story,
      12,
      [
        ran,
        entry("/assets/unmapped.js", "function c(){}", [
          { startOffset: 0, endOffset: 14, count: 1 },
        ]),
      ],
      null,
    )
    assert.deepEqual(gap.recorded, [])
    assert.equal(tracer.check(story, 12, undefined, null), null)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("the inputs of each project check hold its file", () => {
  // Else a change to the file selects no check.
  for (const { id, file, inputs, ownInputs = [] } of listProjects())
    assert.ok(
      [...inputs, ...ownInputs].some((input) => matchesInput(input, file)),
      id,
    )
})

test("a cargo check runs the format check, clippy and the tests in its package directory with only the Cargo environment", () => {
  const home = mkdtempSync(join(tmpdir(), "ctxpipe-cargo-"))
  try {
    const tools = join(home, "bin")
    mkdirSync(tools)
    const channel = readFileSync(
      join(root, "packages/scip-tsrs/rust-toolchain.toml"),
      "utf8",
    ).match(/channel = "([^"]+)"/)[1]
    const tool = (name, body) =>
      writeFileSync(join(tools, name), `#!/bin/sh\n${body}\n`, {
        mode: 0o755,
      })
    tool(
      "rustup",
      `case "$1" in
  toolchain) echo "${channel}-aarch64-apple-darwin" ;;
  *) printf 'rustfmt-aarch64-apple-darwin\\nclippy-aarch64-apple-darwin\\n' ;;
esac`,
    )
    tool(
      "cargo",
      `echo "$PWD|$*|$(env | cut -d= -f1 | sort | tr '\\n' ' ')" >> "$HOME/cargo.log"`,
    )
    const id = "cargo:test:packages/scip-tsrs/Cargo.toml"
    const result = spawnSync(
      process.execPath,
      [script("run.mjs"), "--logs", join(home, "logs")],
      {
        cwd: root,
        encoding: "utf8",
        input: `${id}\n`,
        env: {
          ...process.env,
          HOME: home,
          PATH: `${tools}:${process.env.PATH}`,
          // A value of the host that a build script must not read.
          SECRET_OF_THE_HOST: "secret",
        },
      },
    )
    assert.equal(result.status, 0, result.stderr)
    assert.equal(records(result)[0].status, "passed", result.stdout)
    const runs = readFileSync(join(home, "cargo.log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("|"))
    assert.deepEqual(
      runs.map(([directory, args]) => [directory, args]),
      ["fmt --check", "clippy --locked -- -D warnings", "test --locked"].map(
        (args) => [join(root, "packages/scip-tsrs"), args],
      ),
    )
    for (const [, , names] of runs) {
      const environment = names.trim().split(" ")
      assert.ok(environment.includes("PATH") && environment.includes("HOME"))
      assert.ok(!environment.includes("SECRET_OF_THE_HOST"), names)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("the crate age check selects on the folder of each tracked Cargo.lock", () => {
  const result = node([script("list.mjs")])
  assert.equal(result.status, 0, result.stderr)
  const check = JSON.parse(result.stdout).checks.find(
    ({ lane }) => lane === "cargo-lock-age",
  )
  const locks = spawnSync("git", ["ls-files", "--", "*Cargo.lock"], {
    cwd: root,
    encoding: "utf8",
  })
    .stdout.trim()
    .split("\n")
  assert.ok(locks.length > 0)
  for (const lock of locks)
    assert.ok(check.inputs.includes(lock.replace(/Cargo\.lock$/, "**")), lock)
  // A Cargo configuration or workspace file above a package selects the
  // check and the cargo check of the package.
  const cargo = JSON.parse(result.stdout).checks.find(
    ({ family }) => family === "cargo",
  )
  for (const input of [
    ".cargo/**",
    "packages/.cargo/**",
    "Cargo.toml",
    "Cargo.lock",
    "packages/Cargo.toml",
  ]) {
    assert.ok(check.inputs.includes(input), input)
    assert.ok(cargo.inputs.includes(input), input)
  }
  // A new Cargo package in any folder selects the crate age check.
  for (const input of ["**/Cargo.lock", "**/Cargo.toml"])
    assert.ok(check.inputs.includes(input), input)
})

// CTX-1465: a change to a file of an ops package must select the typecheck
// and the tests of that package, as CI runs them.
test("a change to a file of an ops package selects the typecheck and the tests of that package", () => {
  const checks = listProjects()
  const commands = projectCommands()
  const selected = (path) =>
    checks
      .filter(({ inputs }) => inputs.some((input) => matchesInput(input, path)))
      .map(({ id }) => id)
  assert.deepEqual(
    selected("ops/observability/cost-telemetry/src/providers/linear.test.ts")
      .filter((id) => !id.startsWith("build:"))
      .sort(),
    [
      "policy:package-tests-cost-telemetry:ops/observability/cost-telemetry/package.json",
      "typecheck:cost-telemetry:ops/observability/cost-telemetry/tsconfig.json",
    ],
  )
  const packages = parseYaml(
    readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"),
  ).packages.filter((directory) => directory.startsWith("ops/"))
  assert.ok(packages.includes("ops/observability/cost-telemetry"))
  for (const directory of packages) {
    const { name, scripts = {} } = JSON.parse(
      readFileSync(join(root, directory, "package.json"), "utf8"),
    )
    const ids = selected(`${directory}/src/index.ts`)
    if (existsSync(join(root, directory, "tsconfig.json")))
      assert.ok(
        ids.some(
          (id) =>
            id.startsWith("typecheck:") &&
            id.endsWith(`:${directory}/tsconfig.json`),
        ),
        `${directory} has no typecheck in scripts/ci/projects.json`,
      )
    if (scripts.test) {
      const id = `policy:package-tests-${name}:${directory}/package.json`
      assert.ok(ids.includes(id), `${directory} has no test check`)
      assert.deepEqual(commands.get(id), [["pnpm", "--filter", name, "test"]])
    }
  }
})

test("every check has the root toolchain files among its inputs, and a Storybook check has the UI package file instead of the root package.json", () => {
  const result = node([script("list.mjs")])
  assert.equal(result.status, 0, result.stderr)
  const { checks } = JSON.parse(result.stdout)
  assert.ok(checks.some(({ lane }) => lane === "visual"))
  assert.ok(checks.some(({ lane }) => lane === "plays"))
  // The smoke check is selected only by the files of the tool surface: a
  // toolchain file does not change its verdict.
  // Cargo, not Node or pnpm, builds and tests a Rust package, and its
  // toolchain pin is in the package directory.
  for (const { id, family, inputs } of checks.filter(
    (check) => !check.selectBy && check.family !== "cargo",
  )) {
    for (const file of [
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      ".node-version",
      family === "storybook" ? "apps/ui/package.json" : "package.json",
    ])
      assert.ok(inputs.includes(file), `${id} lacks input ${file}`)
    if (family === "storybook")
      assert.ok(
        !inputs.includes("package.json"),
        `${id} has input package.json`,
      )
  }
})

test("the key of each cached check holds the module that lists and runs it", () => {
  // A key holds the static import closure of each code input. run.mjs
  // imports families.mjs, which imports each family module, so a Vitest or
  // Storybook key holds lanes.mjs, storybook.mjs, visual.mjs and the trace
  // files. A project check runs a command of projects.mjs. Thus a change to
  // how a check is listed or run changes its key, and no stored pass of the
  // old definition matches (scripts/checks/README.md, A change to a
  // definition of checks).
  const result = node([script("list.mjs")])
  assert.equal(result.status, 0, result.stderr)
  const { checks } = JSON.parse(result.stdout)
  const cached = checks.filter(
    (check) => !check.stochastic && check.cacheable !== false,
  )
  assert.ok(cached.length > 1000)
  for (const { id, family, inputs } of cached)
    assert.ok(
      inputs.includes(
        ["vitest", "storybook"].includes(family)
          ? "scripts/checks/run.mjs"
          : "scripts/checks/projects.mjs",
      ),
      id,
    )
})

test("the runner inputs of a check of a selectAll lane are its runner files and the runner inputs of its lane, the same in each check of a lane, and no other input matches one", () => {
  // A selector keeps a screenshot check (`selectAll`) only when an input
  // other than a runner input reached it. The factory reads the lane inputs
  // from one check of each lane name, and it treats a runner file that
  // another input also matches as a normal lane input. A prerequisite module
  // is a runner file of gate.mjs, but no runner input: a screenshot check
  // keeps a change to its own prerequisite (visual-container,
  // storybook-build).
  const isRunnerFile = (path) =>
    !path.startsWith("scripts/checks/prerequisites/") &&
    decideMode({
      config: {
        mode: "gate",
        factory: { version: "1".repeat(40), sha256: "2".repeat(64) },
      },
      event: "pull_request",
      fork: false,
      changed: [path],
    }).runner?.includes(path) === true
  // gate.mjs names the same files: each tracked script of scripts/checks
  // and scripts/ci is a runner file there only when runnerFiles holds it.
  const scripts = spawnSync(
    "git",
    ["ls-files", "scripts/checks", "scripts/ci"],
    {
      cwd: root,
      encoding: "utf8",
    },
  )
    .stdout.split("\n")
    .filter((file) => file.endsWith(".mjs"))
  assert.ok(scripts.length > 20)
  assert.deepEqual(scripts.filter(isRunnerFile).sort(), [...runnerFiles].sort())
  const result = node([script("list.mjs")])
  assert.equal(result.status, 0, result.stderr)
  const { checks } = JSON.parse(result.stdout)
  const byLane = new Map()
  for (const check of checks) {
    const expected = check.selectAll
      ? check.inputs.filter(
          (input) =>
            isRunnerFile(input) ||
            laneRunnerInputs[check.lane]?.includes(input),
        )
      : []
    assert.deepEqual(check.runnerInputs ?? [], expected, check.id)
    for (const file of expected)
      for (const input of check.inputs)
        if (input !== file)
          assert.ok(
            !matchesInput(input, file),
            `${check.id}: ${input} matches ${file}`,
          )
    const lane = check.lane
    const runnerList = JSON.stringify(check.runnerInputs ?? [])
    assert.equal(
      byLane.get(lane) ?? runnerList,
      runnerList,
      `${lane}: one list for each lane`,
    )
    byLane.set(lane, runnerList)
  }
  // The screenshot lane has the Node pin and the runner as runner inputs.
  assert.equal(
    byLane.get("visual"),
    JSON.stringify([".node-version", "scripts/checks/run.mjs"]),
  )
})

test("the manifest lists a check for each job of the other pull request workflows", () => {
  const result = node([script("list.mjs")])
  assert.equal(result.status, 0, result.stderr)
  const checks = new Map(
    JSON.parse(result.stdout).checks.map((check) => [check.id, check]),
  )
  const lane = (family, name) =>
    [...checks.values()].filter(
      (check) => check.family === family && check.lane === name,
    )
  // cli-test.yaml is gone: the cli lane runs in the package tests job.
  assert.ok(lane("vitest", "cli").length > 0)
  assert.ok(lane("vitest", "cli")[0].inputs.includes("packages/cli/src/**"))
  assert.ok(lane("vitest", "ui").length > 0)
  // The Lint and format job of ci.yaml runs the policy check of the plugin.
  const plugin = checks.get(
    "policy:claude-plugin:scripts/ci/check-claude-plugin.mjs",
  )
  assert.ok(plugin)
  assert.equal(plugin.family, "policy")
  assert.equal(plugin.root, "")
  assert.equal(plugin.runtime, "node")
  assert.equal(plugin.stochastic, undefined)
  for (const input of [
    "plugins/**",
    ".claude-plugin/**",
    "scripts/ci/check-claude-plugin.mjs",
    "scripts/checks/projects.mjs",
  ])
    assert.ok(plugin.inputs.includes(input), input)
  assert.deepEqual(placeOf(plugin.id), { job: "lint" })
  // Each check that is not stochastic has a job that gives its result in a
  // full run. A host runs a `selectBy` check (the release test on AWS),
  // never CI.
  for (const check of checks.values()) {
    if (check.stochastic || check.selectBy) continue
    assert.ok(runsInOf(check.id), check.id)
  }
})

test("the manifest lists a build check for each production image and package of CI", () => {
  const result = node([script("list.mjs")])
  assert.equal(result.status, 0, result.stderr)
  // A host runs the release test on AWS (`selectBy`), not CI.
  const builds = new Map(
    JSON.parse(result.stdout)
      .checks.filter((check) => check.family === "build" && !check.selectBy)
      .map((check) => [check.id, check]),
  )
  const workflow = readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8")
  const job = (name) =>
    workflow.slice(
      workflow.indexOf(`\n  ${name}:\n`),
      workflow.indexOf("\n\n  ", workflow.indexOf(`\n  ${name}:\n`) + 1),
    )
  // The Production build job has one matrix entry for each image check: the
  // merge gate takes the job `Production build (<name>)` as the result of
  // `build:image-<name>:`. Each entry builds the Dockerfile of its check.
  // The entries of the full run are the JSON fallback of the matrix; in gate
  // mode the plan job gives the same entries for the selected images.
  const entries = JSON.parse(
    /production-builds \|\| '(\[[^']*\])'/.exec(job("production-builds"))[1],
  )
  const images = entries.map(
    ({ name, dockerfile }) => `build:image-${name}:${dockerfile}`,
  )
  assert.deepEqual(
    images.sort(),
    [...builds.keys()].filter((id) => id.startsWith("build:image-")),
  )
  assert.deepEqual(
    jobPlans(images, new Map())["production-builds"].sort((a, b) =>
      a.name.localeCompare(b.name),
    ),
    entries.sort((a, b) => a.name.localeCompare(b.name)),
  )
  assert.ok(!job("production-builds").includes("pnpm install"))
  // An image check exports no image: the builder of `factory check` would
  // load each one into the shared Docker store of the host, with no name
  // (CTX-1551).
  const commands = projectCommands()
  for (const id of images)
    for (const command of commands.get(id))
      assert.ok(command.includes("--output=type=cacheonly"), id)
  assert.equal(
    fullRunResults(
      [],
      {},
      stepResults({
        jobs: [{ name: "Production build (ui)", conclusion: "failure" }],
      }),
    )("build:image-ui:apps/ui/Dockerfile"),
    "failed",
  )
  assert.ok(job("packages").includes("pnpm --reporter=silent checks:run"))
  const expected = {
    "build:image-backend:apps/backend/Dockerfile": [
      "apps/backend/**",
      "shared/**",
      "patches/**",
      ".dockerignore",
    ],
    "build:image-worker:apps/backend/Dockerfile.worker": [
      "apps/backend/**",
      "shared/**",
    ],
    "build:image-ui:apps/ui/Dockerfile": [
      "apps/ui/**",
      "apps/backend/package.json",
    ],
    "build:image-codesearch:apps/codesearch/Dockerfile": [
      "apps/codesearch/**",
      "shared/**",
    ],
    "build:image-docs:apps/docs/Dockerfile": ["apps/docs/**"],
    "build:image-chat-sandbox:scripts/chat-sandbox/Dockerfile": [
      "scripts/chat-sandbox/**",
    ],
    "build:image-cost-telemetry:ops/observability/cost-telemetry/Dockerfile": [
      "ops/observability/cost-telemetry/**",
    ],
    "build:package-backend:apps/backend/package.json": [
      "apps/backend/**",
      "shared/**",
    ],
    "build:package-codesearch:apps/codesearch/package.json": [
      "apps/codesearch/**",
      "shared/**",
    ],
    "build:package-aws-cdk:packages/aws-cdk/package.json": [
      "packages/aws-cdk/**",
    ],
    "build:package-cli:packages/cli/package.json": ["packages/cli/**"],
  }
  assert.deepEqual([...builds.keys()].sort(), Object.keys(expected).sort())
  for (const [id, inputs] of Object.entries(expected)) {
    const check = builds.get(id)
    assert.ok(existsSync(join(root, check.file)), `${check.file} is missing`)
    for (const input of [...inputs, "pnpm-lock.yaml"])
      assert.ok(check.inputs.includes(input), `${id} lacks input ${input}`)
    assert.ok(check.intent, id)
    const image = check.lane.startsWith("image-")
    // A pass of an agent host counts in CI: a key holds the platform that the
    // image builds for, not the OS of the host.
    assert.equal(check.cacheable ?? true, true, id)
    assert.equal(check.portable, true, id)
    assert.deepEqual(
      check.programs ?? [],
      image ? ["container-platform"] : [],
      id,
    )
    assert.deepEqual(runsInOf(id), {
      job: image ? "production-builds" : "packages",
    })
  }
  assert.deepEqual(
    builds.get("build:image-codesearch:apps/codesearch/Dockerfile")
      .prerequisites,
    ["docker"],
  )
  // The backend and codesearch builds run Bun: a cache key holds its version.
  for (const name of ["backend", "codesearch"]) {
    const check = builds.get(`build:package-${name}:apps/${name}/package.json`)
    assert.equal(check.runtime, "bun")
    assert.deepEqual(check.prerequisites, ["bun"])
  }
  assert.equal(
    builds.get("build:package-cli:packages/cli/package.json").runtime,
    "node",
  )
})

test("the key of an image build holds each file that its Dockerfile copies and the digest of each base image", () => {
  const result = node([script("list.mjs")])
  assert.equal(result.status, 0, result.stderr)
  const builds = JSON.parse(result.stdout).checks.filter((check) =>
    check.lane.startsWith("image-"),
  )
  assert.equal(builds.length, 7)
  for (const check of builds) {
    const name = check.lane.slice("image-".length)
    const { context } = images.find(({ image }) => image === name)
    // The stage `ui-imports` copies the whole of these two directories, and
    // gives the build only the files of uiBundledImports(), which are inputs.
    // An import that adds a file to that list is in a file that is an input.
    const picked = name === "ui" ? ["apps/backend/src", "shared"] : []
    assert.deepEqual(
      uncoveredSources(root, {
        dockerfile: check.file,
        context,
        inputs: check.inputs.map((input) => input.replace(/\/\*\*$/, "")),
      }).sort(),
      picked,
      check.id,
    )
    assert.ok(check.inputs.includes(check.file), check.id)
    // Without a digest, a tag can give another base image for the same key.
    const text = readFileSync(join(root, check.file), "utf8")
    const stages = [...text.matchAll(/^FROM\s+\S+(?:\s+AS\s+(\S+))?/gim)].map(
      ([, stage]) => stage,
    )
    for (const [, base] of text.matchAll(/^FROM\s+(?:--\S+\s+)*(\S+)/gim))
      assert.ok(
        base === "scratch" ||
          stages.includes(base) ||
          /@sha256:[0-9a-f]{64}$/.test(base),
        `${check.file}: ${base} has no digest`,
      )
  }
})

test("the UI image selects on the backend files that the UI build bundles, not on the whole backend", () => {
  const result = node([script("list.mjs")])
  assert.equal(result.status, 0, result.stderr)
  const ui = JSON.parse(result.stdout).checks.find(
    (check) => check.id === "build:image-ui:apps/ui/Dockerfile",
  )
  const selects = (path) => ui.inputs.some((input) => matchesInput(input, path))
  for (const file of [...uiBundledImports(), "apps/backend/package.json"])
    assert.ok(ui.inputs.includes(file), file)
  // apps/ui/src/components/onboarding/org-name.ts imports it as a value.
  assert.ok(selects("apps/backend/src/domain/workspaces/slug.ts"))
  // No UI file imports it, but sources-file.ts and providers/git.ts, which
  // the UI imports, import it as a value: the build bundles it.
  const github = "apps/backend/src/domain/workspace-sources/providers/github"
  const uiFiles = readdirSync(join(root, "apps/ui/src"), { recursive: true })
  for (const file of uiFiles.filter((file) => /\.tsx?$/.test(file)))
    assert.ok(
      !readFileSync(join(root, "apps/ui/src", file), "utf8").includes(
        github.replace("apps/backend/src/", "backend/"),
      ),
      file,
    )
  assert.ok(selects(`${github}.ts`))
  // The UI imports it only as a type, which the build erases.
  assert.ok(
    !selects("apps/backend/src/routes/v1/workspace-sources-contract.ts"),
  )
  // The UI does not import it.
  assert.ok(!selects("apps/backend/src/app/app.ts"))
})

test("the project check times job selects the typecheck, lint and policy checks that can be cached", () => {
  const workflow = readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8")
  const step = workflow
    .split("\n      - name: ")
    .find((part) => part.startsWith("Project checks through the check runner"))
  assert.ok(step, "the job has the check runner step")
  const filter = step.match(/jq -r '([^']*)'/)
  assert.ok(filter, "the step filters checks with jq")
  const listed = spawnSync("node", ["scripts/checks/list.mjs"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  })
  assert.equal(listed.status, 0, listed.stderr)
  const manifest = JSON.parse(listed.stdout)
  const selected = spawnSync("jq", ["-r", filter[1]], {
    input: listed.stdout,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  })
  assert.equal(selected.status, 0, selected.stderr)
  const ids = selected.stdout.split("\n").filter(Boolean)
  const expected = manifest.checks
    .filter(
      (c) =>
        ["typecheck", "lint", "policy"].includes(c.family) &&
        c.cacheable !== false,
    )
    .map((c) => c.id)
  // No policy check of the manifest is uncacheable, so a made-up one shows
  // that the filter leaves such a check out.
  const uncacheable = spawnSync("jq", ["-r", filter[1]], {
    input: JSON.stringify({
      checks: [
        { id: "policy:remote:x.mjs", family: "policy", cacheable: false },
      ],
    }),
    encoding: "utf8",
  })
  assert.equal(uncacheable.status, 0, uncacheable.stderr)
  assert.equal(uncacheable.stdout, "")
  for (const family of ["typecheck", "lint", "policy"])
    assert.ok(
      ids.some((id) => id.startsWith(`${family}:`)),
      family,
    )
  assert.deepEqual(ids.sort(), expected.sort())
})

test("the Lint and format job runs each lint and policy check of CI through the check runner, and no other command", () => {
  const { jobs } = parseYaml(
    readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8"),
  )
  // Each rule of the job is a check of the manifest, so the merge gate can
  // select it and accept a stored pass. A step that runs a command outside
  // the check runner would run a rule that the gate cannot select or cache.
  const commands = jobs.lint.steps
    .filter((step) => step.run)
    .map((step) => step.run.trim())
  const runners = commands.filter((command) =>
    /scripts\/checks\/(run|selected)\.mjs/.test(command),
  )
  assert.equal(runners.length, 2, commands.join("\n---\n"))
  for (const command of commands)
    assert.ok(
      runners.includes(command) ||
        [
          "corepack enable",
          "pnpm install --frozen-lockfile",
          "cat .ci-results/checks/*.log || true",
        ].includes(command),
      command,
    )
  // In a full run, the jq filter of the runner step selects each lint and
  // policy check that this job runs.
  const filter = runners
    .find((command) => command.includes("run.mjs"))
    .match(/jq -r '([^']*)'/)
  assert.ok(filter, "the full run filters the checks with jq")
  const listed = node([script("list.mjs")])
  assert.equal(listed.status, 0, listed.stderr)
  const selected = spawnSync("jq", ["-r", filter[1]], {
    input: listed.stdout,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  })
  assert.equal(selected.status, 0, selected.stderr)
  const expected = JSON.parse(listed.stdout)
    .checks.filter((check) => placeOf(check.id).job === "lint")
    .map((check) => check.id)
  for (const family of ["lint", "policy"])
    assert.ok(
      expected.some((id) => id.startsWith(`${family}:`)),
      family,
    )
  assert.deepEqual(
    selected.stdout.split("\n").filter(Boolean).sort(),
    expected.sort(),
  )
  // The workflow guards must not depend on the LLM stage, and the date
  // decides the unstable screenshot list: the Merge gate job runs them on
  // each pull request.
  const always = jobs["merge-gate"].steps.find(
    (step) => step.name === "Workflow guards and the unstable screenshot list",
  )
  assert.equal(always.if, "always()")
  for (const name of [
    "workflow-credentials",
    "secret-jobs",
    "workflow-inputs",
    "runners",
    "unstable-list",
  ])
    assert.match(always.run, new RegExp(` ${name}[ ;]`), name)
  // In gate mode, the job runs the checks of its plan.
  assert.ok(
    runners.includes(
      'node scripts/checks/selected.mjs .ci-results/lint "$RUNNER_TEMP/plan/plan.json" lint',
    ),
  )
})

test("each test file of the CI scripts is a policy check that selects on the files it reads", () => {
  const listed = node([script("list.mjs")])
  assert.equal(listed.status, 0, listed.stderr)
  const checks = new Map(
    JSON.parse(listed.stdout).checks.map((check) => [check.file, check]),
  )
  const files = readdirSync(join(root, "scripts/tests")).filter((name) =>
    /\.test\.(mjs|sh)$/.test(name),
  )
  assert.ok(files.length > 30)
  for (const name of files) {
    const check = checks.get(`scripts/tests/${name}`)
    assert.ok(check, name)
    assert.equal(
      check.id,
      `policy:tests-${name.replace(/\.test\.(mjs|sh)$/, "")}:scripts/tests/${name}`,
    )
    assert.deepEqual(placeOf(check.id), { job: "lint" })
    for (const input of ["scripts/**", ".github/**", "pnpm-lock.yaml"])
      assert.ok(check.inputs.includes(input), `${name}: ${input}`)
    // A shell test runs fixed fixtures through POSIX options of bash, grep,
    // sed, jq and python3 only, so a pass on macOS counts on Linux.
    assert.equal(check.portable, true, name)
  }
  // A test that reads the whole manifest or the files of the apps selects
  // on them.
  for (const name of [
    "ci-checks-repo",
    "ci-merge-gate",
    "ci-merge-gate-plan",
    "ci-critics",
    "ci-test-policy",
    "ci-service-pins",
  ]) {
    const { inputs } = checks.get(`scripts/tests/${name}.test.mjs`)
    for (const input of ["apps/**", "packages/**"])
      assert.ok(inputs.includes(input), `${name}: ${input}`)
  }
  // The other tests of the runner read no app file, so a change to an app
  // does not select them.
  for (const name of ["ci-runners", "ci-checks"]) {
    const { inputs } = checks.get(`scripts/tests/${name}.test.mjs`)
    assert.ok(
      inputs.every(
        (input) =>
          !/^(apps|packages)\//.test(input) ||
          [
            "apps/ui/.storybook/**",
            "packages/visual-review/src/**",
            "apps/backend/package.json",
          ].includes(input),
      ),
      `${name}: ${inputs.join(", ")}`,
    )
  }
  // The policy scripts that ran only as steps of the lint job are checks too.
  for (const lane of ["docs-links", "visual-container"])
    assert.ok(checks.get(`scripts/ci/check-${lane}.mjs`), lane)
})

test("a trace of a nightly run matches the schema, with its plan and its last full trace", () => {
  const document = schema("trace")
  const trace = {
    schemaVersion: 1,
    commit: "a".repeat(40),
    checks: [],
    planId: "b".repeat(32),
    fullTraceCommit: "c".repeat(40),
    fullTraceAt: "2026-11-10T02:30:00Z",
  }
  validate(trace, document, document)
  assert.throws(() =>
    validate({ ...trace, planId: "../x" }, document, document),
  )
})

test("a planned job traces its checks when TRACE names a folder", () => {
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-selected-trace-"))
  try {
    const id = "vitest:ui:apps/ui/src/components/onboarding/org-name.test.ts"
    const planPath = join(directory, "plan.json")
    writeFileSync(
      planPath,
      JSON.stringify({ jobs: { "package-tests": { ids: [id], rerun: [] } } }),
    )
    const results = join(directory, "selected")
    const run = spawnSync(
      process.execPath,
      [script("selected.mjs"), results, planPath, "package-tests"],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, TRACE: results },
        maxBuffer: 64 * 1024 * 1024,
      },
    )
    assert.equal(run.status, 0, run.stderr)
    const trace = JSON.parse(
      gunzipSync(readFileSync(join(results, "trace.json.gz"))).toString("utf8"),
    )
    assert.deepEqual(
      trace.checks.map((check) => check.id),
      [id],
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

// The order in which the runner starts and ends the commands of the checks,
// with stand-ins of `pnpm`, `docker` and `bash` (the codesearch lane starts
// `bash run-vitest-docker.sh`) first on PATH. Each stand-in writes
// "start <command>" to one log, and "end <command>" when it ends. With
// `together`, a stand-in (not the package build) ends only when that many
// commands started since the last end before its own start, or after 20
// seconds, so the order of the
// lines shows which commands ran at the same time and does not depend on how
// fast the host is. The stand-ins write no result, so a check of the
// codesearch lane does not pass.
function commandOrder(ids, env, together) {
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-order-"))
  try {
    const bin = join(directory, "bin")
    mkdirSync(bin)
    const log = join(directory, "order.log")
    const wait = together
      ? `[ "$1" = --filter ] || for _ in $(seq 200); do
  [ $(( $(grep -c '^start' "${log}") - ended )) -ge ${together} ] && break
  sleep 0.1
done`
      : ""
    for (const name of ["pnpm", "docker", "bash"])
      writeFileSync(
        join(bin, name),
        `#!/bin/sh
[ "$1" = info ] && exit 0
ended=$(grep -c '^end' "${log}" 2>/dev/null)
echo "start ${name} \${1##*/}" >> "${log}"
${wait}
echo "end ${name} \${1##*/}" >> "${log}"
`,
        { mode: 0o755 },
      )
    const result = spawnSync(
      process.execPath,
      [join(root, "scripts/checks/run.mjs"), "--logs", join(directory, "logs")],
      {
        cwd: root,
        encoding: "utf8",
        input: `${ids.join("\n")}\n`,
        env: { ...env, PATH: `${bin}:${process.env.PATH}` },
      },
    )
    assert.ok(existsSync(log), result.stdout + result.stderr)
    return readFileSync(log, "utf8").trim().split("\n")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

// The Vitest lane comes before the image build: a runner that waits on its
// command in a blocking call would hold back the families after it.
const orderIds = [
  "build:package-cli:packages/cli/package.json",
  "vitest:codesearch:apps/codesearch/src/auth/jwt.test.ts",
  "build:image-backend:apps/backend/Dockerfile",
  "lint:oxlint:.oxlintrc.json",
  "lint:format:.oxfmtrc.json",
]

test("with a host cap of workers, the runner runs a package build alone, then the checks of the other families together", () => {
  // factory check sets VITEST_MAX_WORKERS to the CPUs of a host slot. A
  // package build writes its output into the checkout, so no other check
  // runs beside it.
  const order = commandOrder(
    orderIds,
    { ...process.env, VITEST_MAX_WORKERS: "4" },
    4,
  )
  assert.deepEqual(
    order.slice(0, 2),
    ["start pnpm --filter", "end pnpm --filter"],
    order.join("\n"),
  )
  assert.deepEqual(
    order.slice(2, 6).sort(),
    [
      "start bash run-vitest-docker.sh",
      "start docker buildx",
      "start pnpm format:check",
      "start pnpm lint",
    ],
    order.join("\n"),
  )
  assert.equal(order.length, 10)
})

test("without a host cap of workers, as in CI, the runner runs one check at a time", () => {
  const { VITEST_MAX_WORKERS: _cap, ...env } = process.env
  const order = commandOrder(orderIds, env, 0)
  assert.equal(order.length, 10)
  for (let index = 0; index < order.length; index += 2)
    assert.equal(
      order[index + 1],
      order[index].replace("start", "end"),
      order.join("\n"),
    )
})
