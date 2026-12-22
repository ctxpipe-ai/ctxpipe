import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"

import { parse as parseYaml } from "yaml"

import {
  decideMode,
  describe,
  fullVerdict,
  gateDecision,
  gateText,
  offPullRequestJobs,
} from "../checks/gate.mjs"
import {
  jobPlans,
  nightlyPlan,
  plan,
  moduleOf,
  placeOf,
  readStore,
  runnerImports,
  runnerJobs,
} from "../checks/plan.mjs"
import { schemaErrors } from "../checks/schema.mjs"
import { runsInOf } from "../checks/shard.mjs"

// The gate mode of the merge gate (scripts/checks/README.md, Merge gate):
// the plan of a PR run, the gated verdict, the PR store and the CI jobs that
// run the plan.

const root = fileURLToPath(new URL("../../", import.meta.url))
const sha = (n) => String(n).repeat(40).slice(0, 40)
const key = (n) => String(n).repeat(64).slice(0, 64)
const config = (mode = "gate") => ({
  mode,
  factory: { version: sha(1), sha256: key(2) },
  acceptAgentResults: true,
  acceptPrResults: true,
})

const ui = "vitest:ui:apps/ui/src/a.test.tsx"
const backend = "vitest:backend:apps/backend/src/b.test.ts"
const contract = "vitest:contracts:apps/backend/src/c.contract.test.ts"
const story = "storybook:required:apps/ui/src/d.stories.tsx#d--one"
const lint = "lint:oxlint:.oxlintrc.json"
const image = "build:image-ui:apps/ui/Dockerfile"
const latency = "vitest:latency:apps/backend/src/f.latency.ts"
const addedLatency = "vitest:latency:apps/backend/src/g.latency.ts"
const omitted = "vitest:backend:apps/backend/src/e.test.ts"

const check = (id, reason = { kind: "changed" }) => ({
  id,
  lane: id.split(":")[1],
  reason,
})
const hit = (id, source, n) => ({
  id,
  key: key(n),
  source,
  provenance: {
    hostKind: source === "ci" ? "ci" : "laptop",
    createdAt: "2026-10-28T10:00:00Z",
  },
})

// The record of the select job: the deterministic selection and its cache
// lookup (`factory check --cache-only --json`).
const selectRecord = () => ({
  schemaVersion: 1,
  variant: "b",
  base: sha(6),
  trace: { commit: sha(7), checks: 787 },
  counts: { selected: 7, total: 9, stochasticOmitted: 0 },
  changed: [{ path: "scripts/checks/lanes.mjs", kind: "modified" }],
  selected: [ui, backend, contract, story, lint, image, latency].map((id) =>
    check(id),
  ),
  omitted: [{ id: omitted, lane: "backend", reason: "not reached" }],
  notes: ["variant B"],
  cache: {
    shared: true,
    hits: [hit(story, "ci", 3), hit(lint, "agent", 4)],
    misses: [
      { id: ui, key: key(5), mode: "traced" },
      { id: backend, key: key(6), mode: "traced" },
      { id: contract, key: key(8), mode: "traced" },
    ],
    unkeyed: [],
    notes: [],
  },
})

// The record of the LLM job (`--llm-provider openrouter --dry-run`): it dropped the
// backend test and added a latency check.
const llmRecord = () => ({
  ...selectRecord(),
  selected: [ui, contract, story, lint, image, latency, addedLatency].map(
    (id) => check(id),
  ),
  omitted: [
    { id: omitted, lane: "backend", reason: "not reached" },
    { id: backend, lane: "backend", reason: "dropped by the LLM: same path" },
  ],
  cache: undefined,
  llm: {
    provider: "openrouter",
    fallback: null,
    cached: false,
    latencyMs: 12300,
    usage: { inputTokens: 9000, outputTokens: 800, costUsd: 0.006 },
    change: "renames a UI prop",
    kind: "refactor",
    behaviors: ["UI renders the prop"],
    kept: [{ id: ui, reason: "observes the prop" }],
    dropped: [{ id: backend, reason: "same path" }],
    added: [{ id: addedLatency, reason: "latency check" }],
    floor: 0,
  },
})

function inputs(files) {
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-merge-gate-plan-"))
  for (const [name, value] of Object.entries(files))
    writeFileSync(
      join(directory, name),
      typeof value === "string" || Buffer.isBuffer(value)
        ? value
        : JSON.stringify(value),
    )
  return directory
}

const needs = {
  "merge-gate-manifest": { result: "success" },
  "merge-gate-select": { result: "success" },
}
const store = (entries = [], quarantined = []) =>
  readStore({ schemaVersion: 1, entries, quarantined })

const planOf = (options = {}) =>
  plan({
    config: config(options.mode),
    inputs: inputs({
      "mode.json": { mode: "select", reason: "gate" },
      "selection.json": selectRecord(),
      "llm-selection.json": llmRecord(),
      ...options.files,
    }),
    needs,
    store: options.store ?? store(),
  })

test("the plan takes the LLM selection with the cache lookup of the select job", () => {
  const planned = planOf()
  assert.equal(planned.mode, "gate")
  assert.deepEqual(
    planned.selection.selected.map(({ id }) => id),
    [ui, contract, story, lint, image, latency, addedLatency],
  )
  // The hits of the select job stay; the dropped check has no lookup.
  assert.deepEqual(
    planned.hits.map(({ id, source }) => [id, source]),
    [
      [story, "ci"],
      [lint, "agent"],
    ],
  )
  assert.deepEqual(planned.ran, [ui, contract, image, latency, addedLatency])
  assert.equal(planned.selection.llm.change, "renames a UI prop")
})

// The lookup of the LLM job for the checks that only the LLM stage selected
// (`factory check --cache-only --added --json`): it keys the checks of the
// deterministic selection too.
const addedLookup = (cache = {}) => ({
  ...selectRecord(),
  selected: [...selectRecord().selected, check(omitted)],
  cache: {
    ...selectRecord().cache,
    hits: [...selectRecord().cache.hits, hit(omitted, "agent", 9)],
    ...cache,
  },
})
const withAdded = (lookup, options = {}) =>
  planOf({
    ...options,
    files: {
      "llm-selection.json": {
        ...llmRecord(),
        selected: [...llmRecord().selected, check(omitted)],
        omitted: [{ id: backend, lane: "backend", reason: "dropped" }],
      },
      ...(lookup && { "added-lookup.json": lookup }),
      ...options.files,
    },
  })

test("a check that only the LLM stage selected reuses the pass of its key", () => {
  const planned = withAdded(addedLookup())
  assert.deepEqual(
    planned.hits.map(({ id, source }) => [id, source]),
    [
      [story, "ci"],
      [lint, "agent"],
      [omitted, "agent"],
    ],
  )
  assert.deepEqual(planned.ran, [ui, contract, image, latency, addedLatency])
})

test("a check that only the LLM stage selected runs when no pass has its key, and its pass counts in the next run of the PR", () => {
  const missed = addedLookup({
    hits: [],
    misses: [{ id: omitted, key: key(9), mode: "traced" }],
  })
  assert.ok(withAdded(missed).ran.includes(omitted))
  const entry = (n) => ({
    id: omitted,
    key: key(n),
    run: "1",
    createdAt: "2026-10-28T10:00:00Z",
  })
  assert.ok(
    !withAdded(missed, { store: store([entry(9)]) }).ran.includes(omitted),
  )
  // An input of the check changed, so its key changed: the old pass is no hit.
  assert.ok(
    withAdded(missed, { store: store([entry(1)]) }).ran.includes(omitted),
  )
})

test("the lookup of the LLM job changes no check that the select job looked up", () => {
  // The LLM job gives a hit for a check that the select job missed.
  const planned = withAdded(
    addedLookup({ hits: [hit(ui, "agent", 5), hit(omitted, "agent", 9)] }),
  )
  assert.ok(planned.ran.includes(ui))
  assert.deepEqual(
    planned.hits.map(({ id }) => id),
    [story, lint, omitted],
  )
})

test("without a valid lookup of the LLM job, each check that only the LLM stage selected runs", () => {
  for (const lookup of [
    undefined,
    { ...addedLookup(), cache: undefined },
    { ...addedLookup(), selected: "all" },
  ])
    assert.ok(withAdded(lookup).ran.includes(omitted))
  // A note of the plan says why.
  const offline = addedLookup({
    shared: false,
    hits: [],
    misses: [{ id: omitted, key: key(9), mode: "traced" }],
  })
  for (const [lookup, files, cause] of [
    [
      undefined,
      { "added-lookup-cause.txt": "the lookup did not finish" },
      "the lookup did not finish",
    ],
    [{ ...addedLookup(), cache: undefined }, {}, "no valid lookup"],
    [offline, {}, "the shared store did not answer"],
  ])
    assert.ok(
      withAdded(lookup, { files }).selection.notes.some((note) =>
        note.includes(cause),
      ),
      cause,
    )
})

test("a check that only the LLM stage selected takes no pass that the pin refuses or that the quarantine holds", () => {
  const refused = plan({
    config: { ...config(), acceptAgentResults: false },
    inputs: inputs({
      "mode.json": { mode: "select", reason: "gate" },
      "selection.json": selectRecord(),
      "llm-selection.json": {
        ...llmRecord(),
        selected: [...llmRecord().selected, check(omitted)],
      },
      "added-lookup.json": addedLookup(),
    }),
    needs,
    store: store(),
  })
  assert.ok(refused.ran.includes(omitted))
  assert.ok(
    withAdded(addedLookup(), { store: store([], [key(9)]) }).ran.includes(
      omitted,
    ),
  )
})

test("a failed LLM job, an invalid LLM record or a provider fallback runs the deterministic selection and fails the gate", () => {
  for (const [files, cause] of [
    [
      {
        "llm-selection.json": "",
        "llm-cause.txt": "the selector did not finish in 170 seconds",
      },
      "the selector did not finish in 170 seconds",
    ],
    [
      { "llm-selection.json": { ...llmRecord(), selected: "all" } },
      "no valid selection record",
    ],
    [
      {
        "llm-selection.json": {
          ...llmRecord(),
          llm: { ...llmRecord().llm, fallback: "provider error 503" },
        },
      },
      "LLM fallback (provider error 503)",
    ],
    [
      { "llm-selection.json": { ...llmRecord(), llm: undefined } },
      "the LLM stage did not run",
    ],
    [
      {
        "llm-selection.json": {
          ...llmRecord(),
          packageIntent: { fallback: "timeout", groups: 2 },
        },
      },
      "package intent fallback (timeout)",
    ],
  ]) {
    const kept = planOf({ files })
    // The run stays gated, with the selection of the select job, so that its
    // checks run.
    assert.equal(kept.mode, "gate", cause)
    assert.ok(kept.ran.includes(backend), cause)
    assert.ok(!kept.ran.includes(addedLatency), cause)
    assert.ok(
      kept.selection.notes.includes(
        `llm job: ${cause}; the deterministic selection stays`,
      ),
      cause,
    )
    // A missing model key or a failed model call is a failure (CTO,
    // 2026-12-12): the gate fails with the cause, also when each check passes.
    const { decision } = gateDecision({
      config: config(),
      planned: kept,
      records: kept.ran.map((id) => ({
        schemaVersion: 1,
        id,
        status: "passed",
        durationMs: 1,
        cases: [],
      })),
      needs,
      jobs: { jobs: [] },
      run: { id: "42", attempt: 1, pr: 7, sha: sha(9) },
      store: store(),
      now: new Date("2026-12-12T00:00:00Z"),
    })
    assert.equal(decision.gatedRun.verdict, "fail", cause)
    assert.equal(decision.gatedRun.llmFailure, cause)
    assert.ok(
      gateText(decision, "https://example.com/run").includes(
        `**LLM stage failed:** ${cause}.`,
      ),
      cause,
    )
  }
})

test("a UI-only change starts no Lint job when the passes of its keys are stored, and a full Lint job without the factory", () => {
  // Without the factory selector (a fork, a public clone, a failed select
  // job), no check has a key: the run is full, and each job runs all of its
  // checks.
  const full = plan({
    config: config(),
    inputs: inputs({
      "mode.json": { mode: "select", reason: "gate" },
      "select-cause.txt": "the factory selector is not installed",
    }),
    needs: { ...needs, "merge-gate-select": { result: "failure" } },
    store: store(),
  })
  assert.deepEqual(
    [full.mode, full.reason, full.jobs],
    ["full", "selector unavailable: the factory selector is not installed", {}],
  )
  // With the factory selector on PATH, it computes the real keys of a
  // UI-only change to a copy of HEAD. The factory is private and optional:
  // the public checks stay correct without it.
  const probe = spawnSync("factory", ["check", "--help"], { encoding: "utf8" })
  if (probe.error || probe.status !== 0) return
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-ui-only-"))
  try {
    const run = (command, args, cwd = root) => {
      const result = spawnSync(command, args, {
        cwd,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      })
      assert.equal(result.error, undefined, `${command}: ${result.error}`)
      return result
    }
    const manifest = join(directory, "manifest.json")
    const listed = run(process.execPath, ["scripts/checks/list.mjs"])
    assert.equal(listed.status, 0, listed.stderr)
    writeFileSync(manifest, listed.stdout)
    const toolchain = join(directory, "toolchain.json")
    const recorded = run("factory", [
      "toolchain",
      "--repo",
      root,
      "--manifest",
      manifest,
    ])
    assert.equal(recorded.status, 0, recorded.stderr)
    writeFileSync(toolchain, recorded.stdout)
    const clone = join(directory, "clone")
    const head = run("git", ["rev-parse", "HEAD"]).stdout.trim()
    run("git", ["clone", "-q", "--shared", "--no-checkout", root, clone])
    run("git", ["checkout", "-q", "--detach", head], clone)
    writeFileSync(
      join(clone, "apps/ui/src/components/onboarding/org-name.ts"),
      `${readFileSync(join(clone, "apps/ui/src/components/onboarding/org-name.ts"), "utf8")}export const uiOnlyProbe = 1\n`,
    )
    const selected = run("factory", [
      "check",
      "--repo",
      clone,
      "--base",
      "HEAD",
      "--cache-only",
      "--json",
      "--llm-provider",
      "none",
      "--manifest",
      manifest,
      "--toolchain",
      toolchain,
    ])
    const selection = JSON.parse(selected.stdout.split("\n")[0])
    const ids = selection.selected.map(({ id }) => id)
    // The repository scan of the check tests guards the change; the other
    // tests of the CI scripts and the ADR check do not read it.
    assert.ok(
      ids.includes(
        "policy:tests-ci-checks-repo:scripts/tests/ci-checks-repo.test.mjs",
      ),
    )
    for (const id of ids)
      assert.doesNotMatch(
        id,
        /^policy:(tests-ci-checks:|adr:|tests-[^:]+:scripts\/tests\/[^:]+\.test\.sh$)/,
      )
    // Each selected check of the Lint job has a key. With a stored pass of
    // each key (here the PR store of an earlier run), the Lint job does not
    // start.
    const lint = ids.filter((id) => placeOf(id).job === "lint")
    assert.ok(lint.length > 0)
    assert.deepEqual(
      selection.cache.unkeyed.filter(({ id }) => lint.includes(id)),
      [],
    )
    const planned = plan({
      config: config(),
      inputs: inputs({
        "mode.json": { mode: "select", reason: "gate" },
        "selection.json": selection,
      }),
      needs,
      store: store(
        selection.cache.misses.map(({ id, key }) => ({
          id,
          key,
          run: "1",
          createdAt: "2026-11-14T00:00:00Z",
        })),
      ),
    })
    assert.equal(planned.mode, "gate")
    assert.equal(planned.outputs.lint, undefined)
    assert.equal(planned.jobs.lint, undefined)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("each planned check goes to the job that runs it, and a job without one does not start", () => {
  const planned = planOf()
  assert.deepEqual(Object.keys(planned.outputs).sort(), [
    "package-tests",
    "production-builds",
    "test-shards",
  ])
  // The outputs only start the jobs: a count of checks, or the matrix
  // entries. Each job reads its check ids from plan.json.
  assert.equal(planned.outputs["package-tests"], "1")
  assert.deepEqual(JSON.parse(planned.outputs["test-shards"]), [
    { lane: "selected", shard: 1, count: 1 },
  ])
  assert.deepEqual(planned.jobs["package-tests"], { ids: [ui], rerun: [] })
  assert.deepEqual(planned.jobs["test-shards"], [
    {
      lane: "selected",
      shard: 1,
      count: 1,
      plan: { ids: [contract], rerun: [] },
    },
  ])
  // The report of the shards: the selected contract fits one of the ten
  // shards of a full run.
  assert.deepEqual(Object.keys(planned.shards), ["test-shards"])
  assert.equal(planned.shards["test-shards"].shards, 1)
  assert.equal(planned.shards["test-shards"].fullShards, 10)
  assert.deepEqual(JSON.parse(planned.outputs["production-builds"]), [
    { name: "ui", dockerfile: "apps/ui/Dockerfile" },
  ])
  // A lint or policy check runs in the Lint and format job. The stored pass
  // of the agent covers the only lint check, so that job does not start.
  assert.deepEqual(placeOf(lint), { job: "lint" })
  assert.equal(planned.outputs.lint, undefined)
  // Without the stored pass, the lint job runs only that check.
  const missed = planOf({
    files: {
      "selection.json": {
        ...selectRecord(),
        cache: { ...selectRecord().cache, hits: [hit(story, "ci", 3)] },
      },
    },
  })
  assert.equal(missed.outputs.lint, "1")
  assert.deepEqual(missed.jobs.lint, { ids: [lint], rerun: [] })
  assert.deepEqual(placeOf(latency), {})
  // Every Storybook play runs in the plays shards, after the build.
  const stories = planOf({
    files: {
      "llm-selection.json": {
        ...llmRecord(),
        selected: [
          check("storybook:required:apps/ui/src/e.stories.tsx#e--one"),
          check("storybook:plays:apps/ui/src/e.stories.tsx#e--two"),
        ],
      },
    },
  })
  assert.equal(stories.outputs["storybook-build"], "true")
  assert.equal(stories.jobs["storybook-plays"][0].plan.ids.length, 2)
  // A screenshot check runs in the screenshots shards, after the build.
  const screenshot = "storybook:visual:apps/ui/src/e.stories.tsx#e--one"
  assert.deepEqual(placeOf(screenshot), { job: "storybook-visual" })
  const shots = planOf({
    files: {
      "llm-selection.json": { ...llmRecord(), selected: [check(screenshot)] },
    },
  })
  assert.equal(shots.outputs["storybook-build"], "true")
  assert.deepEqual(JSON.parse(shots.outputs["storybook-visual"]), [
    { lane: "selected", shard: 1, count: 1 },
  ])
  assert.deepEqual(shots.jobs["storybook-visual"][0].plan.ids, [screenshot])
  assert.equal(shots.jobs["storybook-plays"], undefined)
})

test("shadow mode, a fork and a failed selector give a full run", () => {
  const shadow = planOf({ mode: "shadow" })
  assert.equal(shadow.mode, "full")
  assert.deepEqual(shadow.outputs, {})
  assert.deepEqual(shadow.jobs, {})
  assert.deepEqual(shadow.shards, {})
  // The shadow job still reads the combined selection.
  assert.ok(shadow.selection.llm)
  const failed = plan({
    config: config(),
    inputs: inputs({
      "mode.json": { mode: "select", reason: "gate" },
      "select-cause.txt":
        "the selector release does not match the pinned SHA-256",
    }),
    needs: { ...needs, "merge-gate-select": { result: "failure" } },
    store: store(),
  })
  assert.equal(failed.mode, "full")
  assert.match(failed.reason, /does not match the pinned SHA-256/)
  const fork = plan({
    config: config(),
    inputs: inputs({ "mode.json": { mode: "full", reason: "fork PR" } }),
    needs,
    store: store(),
  })
  assert.deepEqual([fork.mode, fork.reason], ["full", "fork PR"])
})

test("a pass of an earlier run of the PR is a hit, and a quarantined key is not", () => {
  const passes = store([
    { id: ui, key: key(5), run: "41", createdAt: "2026-10-28T11:00:00Z" },
    // Another key: the inputs of the check changed since that run.
    { id: contract, key: key(9), run: "41", createdAt: "2026-10-28T11:00:00Z" },
  ])
  const planned = planOf({ store: passes })
  assert.deepEqual(
    planned.hits.find((item) => item.id === ui),
    {
      id: ui,
      key: key(5),
      source: "pr",
      provenance: {
        hostKind: "ci",
        createdAt: "2026-10-28T11:00:00Z",
        run: "41",
      },
    },
  )
  assert.ok(planned.ran.includes(contract))
  assert.ok(!planned.ran.includes(ui))
  // Without acceptPrResults the pass is not accepted, so the check runs again
  // with a rerun on failure.
  const refused = plan({
    config: { ...config(), acceptPrResults: false },
    inputs: inputs({
      "mode.json": { mode: "select", reason: "gate" },
      "selection.json": selectRecord(),
      "llm-selection.json": llmRecord(),
    }),
    needs,
    store: passes,
  })
  assert.ok(refused.ran.includes(ui))
  assert.deepEqual(refused.rerun, [ui])
  // A key that this PR quarantined has no hit of any class.
  const blocked = planOf({ store: store([], [key(3)]) })
  assert.ok(blocked.ran.includes(story))
  assert.deepEqual(blocked.rerun, [story])
  assert.ok(
    blocked.selection.cache.notes.some((note) =>
      note.includes("ci hit is not accepted"),
    ),
  )
  // A store entry that does not parse is left out.
  assert.deepEqual(
    readStore({
      schemaVersion: 1,
      entries: [{ id: ui, key: "x", run: "1" }],
      quarantined: ["y"],
    }),
    { schemaVersion: 1, entries: [], quarantined: [] },
  )
})

// Main-delta carry: the lookup of the select job on the tree of the PR head
// (sha(9)), and the selection of the LLM job on main's delta.
const head = sha(9)
const headLookup = (hits, misses = []) => ({
  ...selectRecord(),
  base: sha(8),
  cache: {
    shared: true,
    hits,
    misses,
    quarantined: [],
    unkeyed: [],
    notes: [],
  },
})
// main's delta (a dependency bump) selects the contract test and omits the
// UI test.
const mainDelta = (llm = {}) => ({
  ...llmRecord(),
  base: head,
  selected: [check(contract, { kind: "package" })],
  omitted: [{ id: ui, lane: "ui", reason: "dropped by the LLM: no zod" }],
  llm: { ...llmRecord().llm, ...llm },
})
const carryOf = ({
  select = selectRecord(),
  lookup,
  delta,
  store: stored,
  accept = config(),
  mode,
  llm = llmRecord(),
} = {}) =>
  plan({
    config: accept,
    inputs: inputs({
      "mode.json": mode ?? { mode: "select", reason: "gate" },
      "selection.json": {
        ...select,
        cache: { quarantined: [], ...select.cache },
      },
      "llm-selection.json": llm,
      "head-lookup.json":
        lookup ?? headLookup([hit(ui, "agent", 11), hit(contract, "ci", 12)]),
      ...(delta !== null && { "main-delta.json": delta ?? mainDelta() }),
    }),
    needs,
    store: stored ?? store(),
  })

test("a pass of the PR head carries when main's delta omits its check, and its check runs when main's delta selects it", () => {
  const planned = carryOf()
  assert.deepEqual(planned.carry, { head, ids: [ui] })
  assert.deepEqual(
    planned.hits.find((item) => item.id === ui),
    {
      id: ui,
      key: key(5),
      source: "carry",
      headSource: "agent",
      headKey: key(11),
      provenance: {
        hostKind: "laptop",
        createdAt: "2026-10-28T10:00:00Z",
      },
    },
  )
  // main's delta selects the contract test: its head pass does not count,
  // and a failure contradicts no pass of its key.
  assert.ok(planned.ran.includes(contract))
  assert.ok(!planned.ran.includes(ui))
  assert.deepEqual(planned.rerun, [])
  // A pass of an earlier run of this PR at the head key carries too.
  const fromPr = carryOf({
    lookup: headLookup([], [{ id: ui, key: key(11), mode: "traced" }]),
    store: store([
      { id: ui, key: key(11), run: "40", createdAt: "2026-10-28T09:00:00Z" },
    ]),
  })
  assert.equal(fromPr.hits.find((item) => item.id === ui)?.headSource, "pr")
})

test("a pass of the PR head carries to no quarantined key of a check that only the LLM stage selected", () => {
  const select = selectRecord()
  const missed = (quarantined) =>
    addedLookup({
      hits: [],
      misses: [{ id: omitted, key: key(9), mode: "traced" }],
      quarantined,
    })
  const lookup = { ...select, cache: { ...select.cache, quarantined: [] } }
  const runs = (added) =>
    withAdded(added, {
      files: {
        "selection.json": lookup,
        // The PR head selects the check, and has a pass for it.
        "head-lookup.json": {
          ...lookup,
          selected: [...lookup.selected, check(omitted)],
          cache: { ...lookup.cache, hits: [hit(omitted, "agent", 1)] },
        },
        "main-delta.json": {
          ...mainDelta(),
          omitted: [{ id: omitted, lane: "backend", reason: "not reached" }],
        },
      },
    }).ran.includes(omitted)
  assert.ok(!runs(missed([])))
  assert.ok(runs(missed([key(9)])))
  // A lookup that did not read the quarantine proves nothing about its keys.
  assert.ok(runs(missed(undefined)))
})

test("a pass of a check that only its own inputs select never carries", () => {
  // The release test on AWS: main's delta omits it also when main changed
  // the code that its key holds.
  const planned = plan({
    config: config(),
    inputs: inputs({
      "mode.json": { mode: "select", reason: "gate" },
      "selection.json": {
        ...selectRecord(),
        cache: { quarantined: [], ...selectRecord().cache },
      },
      "llm-selection.json": llmRecord(),
      "head-lookup.json": headLookup([
        hit(ui, "agent", 11),
        hit(contract, "ci", 12),
      ]),
      "main-delta.json": mainDelta(),
      "manifest.json": {
        schemaVersion: 1,
        checks: [{ id: ui, selectBy: "inputs", ownInputs: ["CHANGELOG.md"] }],
      },
    }),
    needs,
    store: store(),
  })
  assert.ok(!planned.hits.some((item) => item.id === ui))
  assert.ok(planned.ran.includes(ui))
})

test("a pass of the PR head keeps the trust of its class and carries to no quarantined key", () => {
  const ran = (planned) => planned.ran.includes(ui)
  // An agent pass carries only with acceptAgentResults.
  assert.ok(
    ran(carryOf({ accept: { ...config(), acceptAgentResults: false } })),
  )
  // A key that this PR quarantined, at the merge revision or at the head.
  assert.ok(ran(carryOf({ store: store([], [key(5)]) })))
  assert.ok(ran(carryOf({ store: store([], [key(11)]) })))
  // A key that the Results writer quarantined (cache.quarantined of the
  // select job).
  const quarantined = selectRecord()
  quarantined.cache.quarantined = [key(5)]
  assert.ok(ran(carryOf({ select: quarantined })))
  // A head key that the Results writer quarantined, also with a pass of an
  // earlier run of this PR at that key.
  const atHead = headLookup([], [{ id: ui, key: key(11), mode: "traced" }])
  atHead.cache.quarantined = [key(11)]
  assert.ok(
    ran(
      carryOf({
        lookup: atHead,
        store: store([
          {
            id: ui,
            key: key(11),
            run: "40",
            createdAt: "2026-10-28T09:00:00Z",
          },
        ]),
      }),
    ),
  )
  // A check that main's delta neither selects nor omits.
  assert.ok(ran(carryOf({ delta: { ...mainDelta(), omitted: [] } })))
  // The carried check runs, with no rerun, when a later rule runs it: here a
  // job-scoped ci.yaml change.
  const jobs = carryOf({
    mode: { mode: "select", reason: "gate", jobs: [placeOf(ui).job] },
  })
  assert.ok(ran(jobs))
  assert.ok(!jobs.rerun.includes(ui))
  assert.deepEqual(jobs.carry.ids, [])
})

test("a check that main's delta selects and that fails here carries its head pass in no later run of the PR", () => {
  // main's delta selects the contract test, which has a ci pass at its head
  // key (12), and it fails at the merge revision.
  const planned = carryOf()
  const { store: next } = gateDecision({
    config: config(),
    planned,
    records: [{ id: contract, status: "failed" }],
    needs: {
      ...needs,
      lint: { result: "success" },
      migrate: { result: "success" },
    },
    jobs: jobs({}),
    run: { id: "42", attempt: 1, pr: 7, sha: sha(3) },
    store: store(),
    now: new Date("2026-10-28T12:00:00Z"),
  })
  assert.deepEqual(next.quarantined, [key(12)])
  // A rerun of the same revision whose main delta omits the check runs it.
  const again = carryOf({
    delta: {
      ...mainDelta(),
      selected: [],
      omitted: [
        { id: ui, lane: "ui", reason: "not reached" },
        { id: contract, lane: "contracts", reason: "not reached" },
      ],
    },
    store: readStore(next),
  })
  assert.ok(again.ran.includes(contract))
  assert.deepEqual(again.carry.ids, [ui])
})

test("a check with a pass of the PR head that did not carry quarantines that pass when it fails", () => {
  const failedHere = (planned) =>
    gateDecision({
      config: config(),
      planned,
      records: [
        { id: ui, status: "failed" },
        { id: contract, status: "passed" },
      ],
      needs: {
        ...needs,
        lint: { result: "success" },
        migrate: { result: "success" },
      },
      jobs: jobs({}),
      run: { id: "42", attempt: 1, pr: 7, sha: sha(3) },
      store: store(),
      now: new Date("2026-10-28T12:00:00Z"),
    }).store.quarantined
  // main's delta fell back, or the class of the pass is not accepted: the
  // UI test runs with its head key, and its failure quarantines it.
  for (const planned of [
    carryOf({ delta: mainDelta({ fallback: "timeout" }) }),
    carryOf({ accept: { ...config(), acceptAgentResults: false } }),
  ]) {
    assert.ok(planned.ran.includes(ui))
    assert.ok(failedHere(planned).includes(key(11)))
  }
})

test("a change to the gate code runs every test of the CI scripts, also one whose head pass would carry", () => {
  const tests = "policy:tests-ci-x:scripts/tests/ci-x.test.mjs"
  const select = selectRecord()
  select.selected.push(check(tests))
  select.cache.misses.push({ id: tests, key: key(7), mode: "static" })
  const llm = llmRecord()
  llm.selected.push(check(tests))
  const planned = carryOf({
    select,
    llm,
    mode: {
      mode: "select",
      reason: "gate",
      gateInputs: ["scripts/checks/plan.mjs"],
    },
    lookup: headLookup([hit(ui, "agent", 11), hit(tests, "agent", 13)]),
    delta: {
      ...mainDelta(),
      omitted: [
        { id: ui, lane: "ui", reason: "not reached" },
        { id: tests, lane: "tests-ci-x", reason: "not reached" },
      ],
    },
  })
  assert.ok(planned.ran.includes(tests))
  assert.ok(!planned.rerun.includes(tests))
  assert.deepEqual(planned.carry.ids, [ui])
})

test("without a valid selection of main's delta whose model steps answered, no pass carries", () => {
  const noQuarantine = selectRecord()
  for (const [options, cause] of [
    [{ delta: null }, "no selection of main's delta"],
    [
      { delta: { ...mainDelta(), selected: "all" } },
      "no valid selection of main's delta",
    ],
    [
      { delta: { ...mainDelta(), llm: undefined } },
      "the LLM stage did not run on main's delta",
    ],
    [
      { delta: mainDelta({ fallback: "provider error 503" }) },
      "LLM fallback on main's delta (provider error 503)",
    ],
    [
      {
        delta: {
          ...mainDelta(),
          packageIntent: { fallback: "timeout", groups: 2 },
        },
      },
      "package intent fallback on main's delta (timeout)",
    ],
    [
      { lookup: { ...headLookup([]), cache: undefined } },
      "no valid lookup of the PR head",
    ],
    // A release of the selector that names no quarantined key.
    [
      {
        select: {
          ...noQuarantine,
          cache: { ...noQuarantine.cache, quarantined: undefined },
        },
      },
      "a cache lookup names no quarantined key",
    ],
    [
      {
        lookup: {
          ...headLookup([hit(ui, "agent", 11)]),
          cache: {
            ...headLookup([hit(ui, "agent", 11)]).cache,
            quarantined: undefined,
          },
        },
      },
      "a cache lookup names no quarantined key",
    ],
  ]) {
    const planned = carryOf(options)
    assert.deepEqual(planned.carry, { cause, ids: [] }, cause)
    assert.ok(planned.ran.includes(ui), cause)
  }
  // The causes that the jobs write.
  const failed = plan({
    config: config(),
    inputs: inputs({
      "mode.json": { mode: "select", reason: "gate" },
      "selection.json": {
        ...selectRecord(),
        cache: { ...selectRecord().cache, quarantined: [] },
      },
      "llm-selection.json": llmRecord(),
      "head-lookup-cause.txt":
        "the lookup of the PR head failed with exit code 2",
    }),
    needs,
    store: store(),
  })
  assert.equal(
    failed.carry.cause,
    "the lookup of the PR head failed with exit code 2",
  )
  // No lookup (main did not move, or no miss): no carry record.
  assert.equal(planOf().carry, undefined)
})

test("the gate report counts and names the carried hits, or says why none carried", () => {
  const records = [{ id: contract, status: "passed" }]
  const decisionOf = (planned) =>
    gateDecision({
      config: config(),
      planned,
      records,
      needs: {
        ...needs,
        lint: { result: "success" },
        migrate: { result: "success" },
      },
      jobs: jobs({}),
      run: { id: "42", attempt: 1, pr: 7, sha: sha(3) },
      store: store(),
    }).decision
  const decision = decisionOf(carryOf())
  assert.equal(decision.gatedRun.verdict, "pass")
  assert.deepEqual(decision.carry, { head, ids: [ui] })
  const text = gateText(decision)
  for (const part of [
    "**Cache hits:** ci 1, pr 0, agent 1, carry 1 of ",
    `**Carry:** 1 pass of the PR head \`${head.slice(0, 12)}\`: \`${ui}\`.`,
    `\`${ui}\``,
    "| carry (agent pass of the head) | laptop |",
  ])
    assert.ok(text.includes(part), part)
  const none = gateText(
    decisionOf(carryOf({ delta: mainDelta({ fallback: "timeout" }) })),
  )
  assert.ok(
    none.includes(
      "**Carry:** none (`LLM fallback on main's delta (timeout)`).",
    ),
    none,
  )
  // main's delta selects every check with a pass of the head.
  const selected = gateText(
    decisionOf(carryOf({ delta: { ...mainDelta(), omitted: [] } })),
  )
  assert.ok(
    selected.includes(
      `**Carry:** no pass of the PR head \`${head.slice(0, 12)}\` counts here.`,
    ),
    selected,
  )
})

test("a change to the gate code or its pin runs every test of the CI scripts, and a hit of one stays", () => {
  // The LLM stage dropped one test of the CI scripts; the select job hit
  // another one.
  const dropped = "policy:tests-ci-a:scripts/tests/ci-a.test.mjs"
  const kept = "policy:tests-ci-b:scripts/tests/ci-b.test.mjs"
  const select = selectRecord()
  const llm = llmRecord()
  const planned = planOf({
    files: {
      "mode.json": {
        mode: "select",
        reason: "gate",
        gateInputs: [".github/merge-gate.json"],
      },
      "selection.json": {
        ...select,
        selected: [...select.selected, check(kept)],
        cache: {
          ...select.cache,
          hits: [...select.cache.hits, hit(kept, "ci", 9)],
        },
      },
      "llm-selection.json": {
        ...llm,
        selected: [...llm.selected, check(kept)],
        omitted: [
          ...llm.omitted,
          { id: dropped, lane: "tests-ci-a", reason: "dropped by the LLM" },
        ],
      },
    },
  })
  assert.equal(planned.mode, "gate")
  assert.equal(
    planned.reason,
    "gate; gate inputs changed (.github/merge-gate.json): the gate code and the pin of the base revision decide, and every test of the CI scripts runs",
  )
  assert.deepEqual(planned.gateInputs, [".github/merge-gate.json"])
  assert.ok(planned.ran.includes(dropped))
  assert.deepEqual(
    planned.selection.selected.find((item) => item.id === dropped).reason,
    { kind: "gate", inputs: [".github/merge-gate.json"] },
  )
  // The key of a test of the CI scripts holds the gate code, so its hit
  // stays.
  assert.ok(planned.hits.some((item) => item.id === kept))
  assert.ok(!planned.ran.includes(kept))
  assert.equal(
    describe({ kind: "gate", inputs: [".github/merge-gate.json"] }),
    "gate input .github/merge-gate.json changed",
  )
  // The gate report says why.
  const { decision } = gateDecision({
    config: config(),
    planned,
    records: [],
    needs,
    jobs: { jobs: [] },
    run: { id: "42", attempt: 1, pr: 7, sha: sha(9) },
    store: store(),
    now: new Date("2026-10-28T12:00:00Z"),
  })
  assert.ok(
    gateText(decision, "https://example.com/run").includes(
      "**Gate inputs changed:** `.github/merge-gate.json`. The gate code and the pin of the base revision decided this run, not the code of this PR, and every test of the CI scripts was selected.",
    ),
  )
})

test("a change to a runner file runs every test of the CI scripts and a canary without its hit in each idle runner job", () => {
  const runnerInputs = ["scripts/checks/run.mjs"]
  const policyTest = "policy:tests-ci-checks:scripts/tests/ci-checks.test.mjs"
  const play = "storybook:plays:apps/ui/src/f.stories.tsx#f--one"
  const shot = "storybook:visual:apps/ui/src/d.stories.tsx#d--one"
  const typecheckUi = "typecheck:ui:apps/ui/tsconfig.json"
  const typecheckCli = "typecheck:cli:packages/cli/tsconfig.json"
  const llm = llmRecord()
  const dropped = (id) => ({
    id,
    lane: id.split(":")[1],
    reason: "dropped by the LLM: the runner does not change it",
  })
  // The trace times: the required story is the cheapest check of the
  // Storybook plays job, and one typecheck has no time.
  const trace = {
    schemaVersion: 1,
    commit: sha(7),
    checks: [
      [story, 1000],
      [play, 5000],
      [typecheckCli, 2000],
    ].map(([id, durationMs]) => ({ id, cases: [{ durationMs }] })),
  }
  // The select job found a stored pass of a typecheck that the LLM stage
  // dropped.
  const select = selectRecord()
  const directory = inputs({
    "mode.json": { mode: "select", reason: "gate", runner: runnerInputs },
    "selection.json": {
      ...select,
      selected: [...select.selected, check(typecheckCli)],
      cache: {
        ...select.cache,
        hits: [...select.cache.hits, hit(typecheckCli, "ci", 9)],
      },
    },
    "llm-selection.json": {
      ...llm,
      omitted: [
        ...llm.omitted,
        ...[policyTest, play, shot, typecheckUi, typecheckCli].map(dropped),
      ],
    },
  })
  writeFileSync(
    join(directory, "trace.json.gz"),
    gzipSync(JSON.stringify(trace)),
  )
  const planned = plan({
    config: config(),
    inputs: directory,
    needs,
    store: store(),
  })
  assert.equal(planned.mode, "gate")
  assert.match(
    planned.reason,
    /; runner changed \(scripts\/checks\/run\.mjs\): every test of the CI scripts runs, and each job that runs checks through the runner runs a check with no stored pass$/,
  )
  // The LLM stage dropped the test of the CI scripts; the floor runs it.
  assert.ok(planned.ran.includes(policyTest))
  assert.deepEqual(
    planned.selection.selected.find((item) => item.id === policyTest).reason,
    { kind: "runner", inputs: runnerInputs },
  )
  assert.equal(
    describe({ kind: "runner", inputs: runnerInputs }),
    "runner scripts/checks/run.mjs changed: a test of the CI scripts",
  )
  // Lint runs the test of the CI scripts, Package tests the UI test and the
  // test shards the contract test, so these jobs get no canary. The
  // Storybook plays job had only a hit, and the typecheck and screenshot
  // jobs had no check: each gets its cheapest check. A check without a trace
  // time comes last.
  assert.deepEqual(planned.runner, {
    inputs: runnerInputs,
    canaries: [typecheckCli, story, shot],
  })
  for (const id of [typecheckCli, story, shot])
    assert.ok(planned.ran.includes(id), id)
  assert.ok(!planned.ran.includes(typecheckUi))
  assert.ok(!planned.ran.includes(play))
  assert.deepEqual(
    planned.selection.selected.find((item) => item.id === shot).reason,
    { kind: "runner", inputs: runnerInputs, job: "storybook-visual" },
  )
  assert.equal(
    describe({ kind: "runner", inputs: runnerInputs, job: "storybook-visual" }),
    "runner scripts/checks/run.mjs changed: the canary of job storybook-visual",
  )
  // A canary gets no hit, and a failure after a stored pass is a
  // contradiction: its job runs it once more. This holds also for a canary
  // that the LLM stage dropped. Another hit stays.
  assert.ok(!planned.hits.some((item) => item.id === story))
  assert.ok(!planned.hits.some((item) => item.id === typecheckCli))
  assert.deepEqual([...planned.rerun].sort(), [story, typecheckCli].sort())
  assert.ok(planned.hits.some((item) => item.id === lint))
  assert.ok(planned.jobs["storybook-visual"])
  assert.ok(planned.jobs.typecheck)
  // The gate report names the runner files and the canaries.
  const { decision } = gateDecision({
    config: config(),
    planned,
    records: [],
    needs,
    jobs: { jobs: [] },
    run: { id: "42", attempt: 1, pr: 7, sha: sha(9) },
    store: store(),
    now: new Date("2026-10-28T12:00:00Z"),
  })
  assert.ok(
    gateText(decision, "https://example.com/run").includes(
      `**Runner changed:** \`scripts/checks/run.mjs\`. Every test of the CI scripts was selected, and each job that runs checks through the runner ran at least one check with no stored pass. Canaries that the plan added: \`${typecheckCli}\`, \`${story}\`, \`${shot}\`.`,
    ),
  )
})

test("on a pull request the upgrade job runs its planned checks with the previous release, and the nightly run keeps the run of every upgrade check", () => {
  // The list test of the plan job checks the plan download and the
  // selected.mjs call of each check job. An incremental nightly run is in
  // gate mode too (nightlyPlan), so only a pull_request takes the gated path.
  const { jobs } = parseYaml(
    readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8"),
  )
  const steps = jobs["upgrade-from-previous-release"].steps
  const gated =
    "needs.merge-gate-plan.outputs.mode == 'gate' && github.event_name == 'pull_request'"
  const [step] = steps.filter((item) => /selected\.mjs/.test(item.run ?? ""))
  assert.equal(step.if, gated)
  assert.equal(step.env.RELEASE_TREE, "${{ runner.temp }}/previous-release")
  for (const other of steps.filter((item) =>
    /scripts\/checks\/run\.mjs/.test(item.run ?? ""),
  ))
    assert.equal(other.if, `!(${gated})`)
})

test("the runner jobs are the jobs of a pull_request run whose steps call the runner", () => {
  const { jobs } = parseYaml(
    readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8"),
  )
  const calls = Object.entries(jobs)
    .filter(([name]) => !offPullRequestJobs.has(name))
    .filter(([, job]) =>
      (job.steps ?? []).some((step) =>
        /scripts\/checks\/(?:selected|run)\.mjs|checks:run\b/.test(
          step.run ?? "",
        ),
      ),
    )
    .map(([name]) => name)
  assert.deepEqual(calls.sort(), [...runnerJobs].sort())
  // The plan places a check of each family in each runner job.
  const samples = {
    lint,
    typecheck: "typecheck:ui:apps/ui/tsconfig.json",
    "test-shards": backend,
    "package-tests": ui,
    packages: "build:package-cli:packages/cli/package.json",
    cargo: "cargo:test:packages/scip-tsrs/Cargo.toml",
    "storybook-plays": story,
    "storybook-visual": "storybook:visual:apps/ui/src/d.stories.tsx#d--one",
    "upgrade-from-previous-release":
      "vitest:upgrade:apps/backend/src/upgrade.test.ts",
  }
  for (const job of runnerJobs) assert.equal(placeOf(samples[job]).job, job)
})

// A manifest entry of a check id.
const entry = (id, inputs = ["package.json", "scripts/checks/run.mjs"]) => {
  const [family, lane, ...file] = id.split(":")
  return {
    id,
    family,
    lane,
    root: "",
    file: file.join(":").split("#")[0],
    inputs,
    portable: true,
    intent: "Catches a fault.",
  }
}
const manifestOf = (checks) => ({ schemaVersion: 1, checks })
const listed = () =>
  [ui, backend, contract, story, lint, image, omitted].map((id) => entry(id))

test("the LLM stage decides a change to a definition of checks, but drops no test of the CI scripts and no check whose definition changed", () => {
  const definitions = {
    mode: "select",
    reason: "gate",
    definitions: ["scripts/checks/lanes.mjs"],
  }
  // The LLM record drops the backend check, a test of the CI scripts and the
  // contract check. The PR gives the contract check one more program.
  const script = "policy:tests-ci-checks:scripts/tests/ci-checks.test.mjs"
  const select = selectRecord()
  const llm = llmRecord()
  const files = {
    "mode.json": definitions,
    "selection.json": {
      ...select,
      selected: [...select.selected, check(script)],
      cache: {
        ...select.cache,
        hits: [...select.cache.hits, hit(script, "agent", 7)],
        misses: select.cache.misses.filter((miss) => miss.id !== contract),
        unkeyed: [],
      },
    },
    "llm-selection.json": {
      ...llm,
      selected: llm.selected.filter((item) => item.id !== contract),
      omitted: [
        ...llm.omitted,
        ...[contract, script].map((id) => ({
          id,
          lane: "x",
          reason: "dropped by the LLM: same path",
        })),
      ],
    },
    "manifest.json": manifestOf(
      [...listed(), entry(script)].map((item) =>
        item.id === contract ? { ...item, programs: ["git"] } : item,
      ),
    ),
    "base-manifest.json": manifestOf([...listed(), entry(script)]),
  }
  const planned = planOf({ files })
  assert.equal(planned.mode, "gate")
  // The drop of the backend check stays, and the added check runs.
  assert.ok(!planned.ran.includes(backend))
  assert.ok(planned.ran.includes(addedLatency))
  // The test of the CI scripts keeps the stored pass that the select job
  // found. The check with the changed definition has none, so it runs.
  assert.deepEqual(
    planned.hits.map(({ id }) => id).sort(),
    [lint, script, story].sort(),
  )
  assert.ok(planned.ran.includes(contract))
  assert.deepEqual(planned.definitions, {
    inputs: ["scripts/checks/lanes.mjs"],
    changed: [contract],
    fresh: [],
    kept: [],
  })
  assert.match(
    planned.reason,
    /definitions of checks changed \(scripts\/checks\/lanes\.mjs\)/,
  )
  // Also a test of the CI scripts that both selections omit runs.
  const unreached = "policy:tests-ci-runners:scripts/tests/ci-runners.test.mjs"
  const omits = (record) => ({
    ...record,
    omitted: [
      ...record.omitted,
      { id: unreached, lane: "x", reason: "not reached" },
    ],
  })
  for (const llmFile of [omits(files["llm-selection.json"]), ""])
    assert.ok(
      planOf({
        files: {
          ...files,
          "selection.json": omits(files["selection.json"]),
          "llm-selection.json": llmFile,
        },
      }).ran.includes(unreached),
    )
  // A pass of an earlier run of the PR counts for a check that the LLM stage
  // dropped and the floor added.
  assert.ok(
    planOf({
      files: {
        ...files,
        "selection.json": {
          ...files["selection.json"],
          cache: select.cache,
        },
      },
      store: store([
        {
          id: contract,
          key: key(8),
          run: "41",
          createdAt: "2026-10-28T11:00:00Z",
        },
      ]),
    }).hits.some(({ id, source }) => id === contract && source === "pr"),
  )
  // A failed LLM job fails the gate, as for each other change.
  const { "llm-selection.json": _llm, ...failed } = files
  assert.equal(
    planOf({ files: { ...failed, "llm-selection.json": "" } }).selection
      .llmFailure,
    "no valid selection record",
  )
  // The gate report says why.
  const { decision } = gateDecision({
    config: config(),
    planned,
    records: [],
    needs,
    jobs: { jobs: [] },
    run: { id: "42", attempt: 1, pr: 7, sha: sha(9) },
    store: store(),
    now: new Date("2026-10-28T12:00:00Z"),
  })
  assert.ok(
    gateText(decision, "https://example.com/run").includes(
      "**Definitions of checks changed:** `scripts/checks/lanes.mjs`. The base revision listed the same tree. The definition of 1 checks changed, and 0 of them could not reuse a stored pass. Checks that the plan kept for a job of a changed family: none.",
    ),
  )
  // More inputs only widen a key, and the intent text is no part of it.
  const wider = listed().map((item) =>
    item.id === lint
      ? { ...item, inputs: [...item.inputs, "knip.json"], intent: "Other." }
      : item,
  )
  assert.deepEqual(
    planOf({
      files: {
        "mode.json": definitions,
        "manifest.json": manifestOf(wider),
        "base-manifest.json": manifestOf(listed()),
      },
    }).hits.map(({ id }) => id),
    [story, lint],
  )
})

test("each job that runs checks of a changed family keeps one check when the LLM stage drops them all", () => {
  // Both listings are equal. The LLM stage drops each Vitest check.
  const other = "vitest:backend:apps/backend/src/slow.test.ts"
  const vitest = [ui, backend, contract, other]
  const select = selectRecord()
  const llm = llmRecord()
  const keep = ({
    definitions = ["scripts/checks/lanes.mjs"],
    hits = [],
    seconds = { [other]: 1000, [backend]: 5000, [contract]: 9000, [ui]: 10 },
    kept = [],
    ...options
  } = {}) =>
    planOf({
      ...options,
      files: {
        "mode.json": { mode: "select", reason: "gate", definitions },
        "selection.json": {
          ...select,
          selected: [...select.selected, check(other)],
          cache: {
            ...select.cache,
            hits: [...select.cache.hits, ...hits],
            misses: [
              ...select.cache.misses,
              { id: other, key: key(1), mode: "traced" },
            ].filter((miss) => !hits.some(({ id }) => id === miss.id)),
          },
        },
        "llm-selection.json": {
          ...llm,
          selected: [
            ...llm.selected.filter(({ id }) => !vitest.includes(id)),
            ...kept.map((id) => check(id)),
          ],
          omitted: [
            ...llm.omitted.filter(({ id }) => !vitest.includes(id)),
            ...vitest
              .filter((id) => !kept.includes(id))
              .map((id) => ({ id, lane: "x", reason: "dropped" })),
          ],
        },
        "manifest.json": manifestOf([...listed(), entry(other)]),
        "base-manifest.json": manifestOf([...listed(), entry(other)]),
        "trace.json.gz": gzipSync(
          JSON.stringify({ checks: [], durations: seconds }),
        ),
      },
    })
  const ranOf = (planned) => planned.ran.filter((id) => vitest.includes(id))
  // No check has a stored pass: the one with the fewest seconds of each job.
  const none = keep()
  assert.deepEqual(none.definitions.changed, [])
  assert.deepEqual(none.definitions.kept.sort(), [other, ui].sort())
  assert.deepEqual(ranOf(none).sort(), [other, ui].sort())
  assert.equal(
    describe(
      none.selection.selected.find((selected) => selected.id === other).reason,
    ),
    "scripts/checks/lanes.mjs changed: one check of its family in job test-shards",
  )
  // A check with a stored pass comes first, and it does not run.
  const passed = keep({ hits: [hit(contract, "agent", 8)] })
  assert.deepEqual(passed.definitions.kept.sort(), [contract, ui].sort())
  assert.deepEqual(ranOf(passed), [ui])
  assert.ok(passed.hits.some(({ id }) => id === contract))
  // So does a pass of an earlier run of the PR.
  const earlier = keep({
    store: store([
      {
        id: backend,
        key: key(6),
        run: "41",
        createdAt: "2026-10-28T11:00:00Z",
      },
    ]),
  })
  assert.deepEqual(earlier.definitions.kept.sort(), [backend, ui].sort())
  assert.deepEqual(ranOf(earlier), [ui])
  // No key holds the list script, so no stored pass proves the change.
  for (const hits of [
    [hit(contract, "agent", 8)],
    [hit(contract, "agent", 8), hit(other, "agent", 1)],
  ])
    assert.deepEqual(
      ranOf(
        keep({
          definitions: ["scripts/checks/lanes.mjs", "scripts/checks/list.mjs"],
          hits,
        }),
      ).sort(),
      [other, ui].sort(),
    )
  // The LLM stage keeps one check with a stored pass that proves nothing: that
  // check runs, and the floor adds no other one to its job.
  const kept = keep({
    definitions: ["scripts/checks/lanes.mjs", "scripts/checks/list.mjs"],
    hits: [hit(contract, "agent", 8)],
    kept: [contract],
  })
  assert.deepEqual(ranOf(kept).sort(), [contract, ui].sort())
  // The lane of a runtime check can name a definition by its folder.
  const folder = "apps/ui/.storybook/**"
  const main = ["apps/ui/.storybook/main.ts"]
  const stories = [...listed(), entry(other)].map((item) =>
    [story, lint].includes(item.id)
      ? { ...item, inputs: [...item.inputs, folder] }
      : item,
  )
  const ofFolder = planOf({
    files: {
      "mode.json": { mode: "select", reason: "gate", definitions: main },
      "llm-selection.json": {
        ...llm,
        selected: llm.selected.filter(({ id }) => ![story, lint].includes(id)),
        omitted: [
          ...llm.omitted,
          ...[story, lint].map((id) => ({ id, lane: "x", reason: "dropped" })),
        ],
      },
      "manifest.json": manifestOf(stories),
      "base-manifest.json": manifestOf(stories),
    },
  })
  assert.deepEqual(ofFolder.definitions.kept, [story])
  // A change of another family keeps nothing here.
  const storybook = keep({ definitions: ["scripts/checks/visual.mjs"] })
  assert.deepEqual(storybook.definitions.kept, [])
})

test("the plan knows the module that runs each check family", () => {
  const text = readFileSync(join(root, "scripts/checks/families.mjs"), "utf8")
  const modules = new Map(
    [...text.matchAll(/^import \{([^}]+)\} from "\.\/([^"]+)"/gm)].flatMap(
      ([, names, file]) =>
        names.split(",").map((name) => [name.trim(), `scripts/checks/${file}`]),
    ),
  )
  const runners = [
    ...text
      .match(/export const runners = \{([^}]+)\}/)[1]
      .matchAll(/(\w+): (\w+)/g),
  ]
  assert.ok(runners.length > 5)
  for (const [, family, runner] of runners)
    assert.equal(moduleOf(family), modules.get(runner), family)
})

test("a check that starts a program without its platform in the key gets no stored pass", () => {
  const output = "apps/backend/converter/target/release/ctxpipe-convert"
  const source = "apps/backend/converter/**"
  const native = { output, inputs: [source], native: true }
  const inputsOf = ["package.json", "scripts/checks/run.mjs", source]
  const select = selectRecord()
  const checks = listed().map((item) =>
    [ui, backend, contract].includes(item.id)
      ? { ...item, inputs: inputsOf }
      : item,
  )
  const freshOf = ({
    builds,
    recorded = ["execs"],
    extra = [],
    changed = [],
  }) =>
    planOf({
      files: {
        "mode.json": {
          mode: "select",
          reason: "gate",
          definitions: ["scripts/checks/builds.mjs"],
        },
        "selection.json": {
          ...select,
          changed,
          selected: [...select.selected, ...extra.map(({ id }) => check(id))],
          cache: {
            ...select.cache,
            hits: [
              ...select.cache.hits,
              hit(ui, "agent", 5),
              hit(backend, "agent", 6),
              hit(contract, "agent", 8),
            ],
            misses: [],
          },
        },
        "llm-selection.json": {
          ...llmRecord(),
          selected: [
            ...llmRecord().selected,
            ...extra.map(({ id }) => check(id)),
          ],
        },
        "manifest.json": { ...manifestOf([...checks, ...extra]), builds },
        "base-manifest.json": { ...manifestOf(checks), builds: [native] },
        // The trace: one check started the program, one did not, and it does
        // not know the contract check.
        "trace.json.gz": gzipSync(
          JSON.stringify({
            checks: [
              {
                id: backend,
                cases: [{ durationMs: 1, execs: [output] }],
                recorded: ["execs"],
              },
              { id: ui, cases: [{ durationMs: 1 }], recorded },
            ],
          }),
        ),
      },
    }).definitions.fresh
  const started = [backend, contract].sort()
  assert.deepEqual(freshOf({ builds: [native] }), [])
  const { native: _native, ...portable } = native
  assert.deepEqual(freshOf({ builds: [portable] }), started)
  assert.deepEqual(freshOf({ builds: [] }), started)
  assert.deepEqual(
    freshOf({ builds: [{ ...native, inputs: ["apps/backend/other/**"] }] }),
    started,
  )
  // A check that only the PR lists has no old entry.
  const added = {
    ...entry("vitest:backend:apps/backend/src/new.test.ts"),
    inputs: inputsOf,
  }
  assert.deepEqual(
    freshOf({ builds: [portable], extra: [added] }),
    [...started, added.id].sort(),
  )
  // With `native`, its key holds the platform, so it runs in CI too.
  assert.deepEqual(freshOf({ builds: [native], extra: [added] }), [added.id])
  // The PR changed the test, and the trace knows only the old one.
  assert.deepEqual(
    freshOf({
      builds: [portable],
      changed: [{ path: "apps/ui/src/a.test.tsx", kind: "modified" }],
    }),
    [...started, ui].sort(),
  )
  // The trace did not record which programs the UI check starts.
  assert.deepEqual(
    freshOf({ builds: [portable], recorded: ["mocks"] }),
    [...started, ui].sort(),
  )
})

test("the pass of the PR author counts for a check whose definition changed, and no pass of the old definition does", () => {
  const added = "storybook:plays:apps/ui/src/f.stories.tsx#f--one"
  const select = selectRecord()
  // Each check has a stored pass for its key. `lint` is a project check.
  const redefine = (paths, change, inputs, base = {}) =>
    planOf({
      files: {
        "mode.json": { mode: "select", reason: "gate", definitions: paths },
        "selection.json": {
          ...select,
          changed: paths.map((path) => ({ path, kind: "modified" })),
          selected: [...select.selected, check(added)],
          cache: {
            ...select.cache,
            hits: [...select.cache.hits, hit(added, "agent", 7)],
          },
        },
        "llm-selection.json": {
          ...llmRecord(),
          selected: [...llmRecord().selected, check(added)],
        },
        "manifest.json": manifestOf([
          ...listed().map((item) =>
            item.id === story ? { ...item, inputs, ...change } : item,
          ),
          entry(added, inputs),
        ]),
        "base-manifest.json": manifestOf(
          listed().map((item) =>
            item.id === story
              ? {
                  ...item,
                  inputs,
                  programs: ["git"],
                  env: [{ name: "A", mode: "value" }],
                  ...base,
                }
              : item,
          ),
        ),
      },
    })
  const runner = ["package.json", "scripts/checks/run.mjs"]
  const old = { programs: ["git"], env: [{ name: "A", mode: "value" }] }
  const reused = (planned) =>
    planned.hits.map(({ id }) => id).filter((id) => id !== lint)
  // The key holds storybook.mjs through the imports of run.mjs, so each
  // stored pass of the key ran with this definition.
  const story2 = ["scripts/checks/storybook.mjs"]
  assert.deepEqual(
    reused(redefine(story2, { ...old, prerequisites: ["docker"] }, runner)),
    [story, added],
  )
  // No key holds the list script, so a pass of the old definition has the
  // same key. Another definition that the key holds does not help.
  for (const paths of [
    ["scripts/checks/list.mjs"],
    [...story2, "scripts/checks/list.mjs"],
  ]) {
    const planned = redefine(
      paths,
      { ...old, prerequisites: ["docker"] },
      runner,
    )
    assert.deepEqual(reused(planned), [], paths.join())
    assert.deepEqual(planned.definitions.fresh, [added, story].sort())
  }
  // The key of a project check holds projects.mjs and no other family
  // module.
  assert.deepEqual(
    reused(
      redefine(
        ["scripts/checks/lanes.mjs"],
        { ...old, prerequisites: ["docker"] },
        ["scripts/checks/projects.mjs"],
      ),
    ),
    [],
  )
  // A definition that the key holds only through an import: a PR that changes
  // the importer can have removed the import, so the key proves nothing.
  const pins = ["scripts/ci/check-pins.mjs"]
  const change = { ...old, prerequisites: ["docker"] }
  const project = ["scripts/checks/projects.mjs"]
  assert.deepEqual(reused(redefine(pins, change, project)), [story, added])
  assert.deepEqual(reused(redefine([...project, ...pins], change, project)), [])
  // An entry that leaves something out of the key: a pass of an earlier
  // push of the PR has the same key when the part that is gone changes.
  for (const change of [
    { ...old, inputs: ["scripts/checks/run.mjs"] },
    { ...old, programs: [] },
    { ...old, env: [] },
    { ...old, runtime: "bun" },
  ])
    assert.deepEqual(
      reused(redefine(story2, change, runner)),
      [added],
      JSON.stringify(change),
    )
})

test("a check whose definition changed and whose key holds the platform runs in CI", () => {
  // The manifest job writes the platform record, and it runs code of the PR.
  const changed = (item, change) => (item.id === story ? change(item) : item)
  const planned = (before, after, builds = {}) =>
    planOf({
      files: {
        "mode.json": {
          mode: "select",
          reason: "gate",
          definitions: ["scripts/checks/storybook.mjs"],
        },
        "manifest.json": {
          ...manifestOf(listed().map((item) => changed(item, after))),
          ...builds,
        },
        "base-manifest.json": {
          ...manifestOf(listed().map((item) => changed(item, before))),
          ...builds,
        },
      },
    }).ran.includes(story)
  const more = (item) => ({ ...item, prerequisites: ["docker"] })
  const local = ({ portable: _portable, ...item }) => item
  assert.equal(
    planned((item) => item, more),
    false,
  )
  assert.equal(
    planned(local, (item) => more(local(item))),
    true,
  )
  // An entry that becomes portable: its old key held the platform.
  assert.equal(
    planned(local, (item) => item),
    true,
  )
})

test("a test file that the PR adds and lists in another lane gives no full run", () => {
  const file = "apps/backend/src/new.contract.test.ts"
  const inBase = `vitest:backend:${file}`
  const inPr = `vitest:contracts:${file}`
  const inTaken = "vitest:contracts:apps/backend/src/old.contract.test.ts"
  const select = selectRecord()
  const planFor = ({
    kind = "added",
    entries = [entry(inPr)],
    base = [entry(inBase)],
    ids = [inPr],
    changed = [{ path: file, kind }],
  }) =>
    planOf({
      files: {
        "mode.json": {
          mode: "select",
          reason: "gate",
          definitions: ["scripts/checks/lanes.mjs"],
        },
        "selection.json": {
          ...select,
          changed,
          selected: [...select.selected, ...ids.map((id) => check(id))],
          cache: {
            ...select.cache,
            hits: [
              ...select.cache.hits,
              ...ids.map((id) => hit(id, "agent", 7)),
            ],
          },
        },
        "llm-selection.json": {
          ...llmRecord(),
          selected: [...llmRecord().selected, ...ids.map((id) => check(id))],
        },
        "manifest.json": manifestOf([...listed(), ...entries]),
        "base-manifest.json": manifestOf([...listed(), ...base]),
      },
    })
  const planned = planFor({})
  assert.equal(planned.mode, "gate")
  assert.deepEqual(planned.definitions.changed, [inPr])
  assert.ok(planned.hits.some(({ id }) => id === inPr))
  // The new entry leaves out an input of the base entry: a stored pass can be
  // from before a change to that input, so the check runs.
  const narrower = planFor({
    entries: [entry(inPr, ["scripts/checks/run.mjs"])],
  })
  assert.deepEqual(narrower.definitions.fresh, [inPr])
  assert.ok(narrower.ran.includes(inPr))
  // The run stays full for a test file of main that moves to another lane,
  // for a new file that the PR lists nowhere, makes stochastic, lists twice or
  // lists in a lane without a job, and for own inputs in the base entry.
  const other = `vitest:hooks:${file}`
  const noJob = `vitest:nowhere:${file}`
  for (const options of [
    { kind: "modified" },
    { entries: [], ids: [] },
    { entries: [{ ...entry(inPr), stochastic: true }] },
    { entries: [entry(inPr), entry(other)], ids: [inPr, other] },
    { entries: [entry(noJob)], ids: [noJob] },
    { base: [{ ...entry(inBase), ownInputs: [file] }] },
  ])
    assert.match(
      planFor(options).reason,
      /the listing of this PR drops 1 check/,
      JSON.stringify(options),
    )
  // One new check does not stand for two of the base listing, and only a
  // Vitest check stands for a Vitest check.
  // The id of the new entry is that of another check, so one selected id
  // would stand for two checks.
  const taken = {
    entries: [{ ...entry(inPr), id: inTaken }],
    base: [entry(inBase), entry(inTaken)],
    ids: [inTaken],
  }
  assert.match(planFor(taken).reason, /drops 1 check/)
  const stories = "apps/ui/src/new.stories.tsx"
  const play = `storybook:plays:${stories}#new--one`
  for (const [count, options] of [
    [2, { base: [entry(inBase), entry(other)] }],
    [
      1,
      {
        base: [entry(`storybook:required:${stories}#new--one`)],
        entries: [entry(play)],
        ids: [play],
        changed: [{ path: stories, kind: "added" }],
      },
    ],
    [
      1,
      {
        base: [entry(`storybook:required:${stories}#new--one`)],
        entries: [entry(`vitest:contracts:${stories}`)],
        ids: [`vitest:contracts:${stories}`],
        changed: [{ path: stories, kind: "added" }],
      },
    ],
  ])
    assert.match(
      planFor(options).reason,
      new RegExp(`the listing of this PR drops ${count} check`),
    )
  // Without the changed files of the selector, the plan cannot compare.
  const { changed: _changed, ...unnamed } = select
  assert.equal(
    planOf({
      files: {
        "mode.json": {
          mode: "select",
          reason: "gate",
          definitions: ["scripts/checks/lanes.mjs"],
        },
        "selection.json": unnamed,
        "manifest.json": manifestOf(listed()),
        "base-manifest.json": manifestOf(listed()),
      },
    }).reason,
    "definitions of checks changed, and the selection does not name the changed files",
  )
  assert.notDeepEqual(
    schemaErrors({ ...select, changed: [{ path: file }] }, "selection.v1", 1),
    [],
  )
})

test("the plan knows each import through which a key holds a definition of checks", () => {
  const importsOf = (file) =>
    existsSync(join(root, file)) && /\.(?:mjs|ts)$/.test(file)
      ? [
          ...new Set(
            [
              ...readFileSync(join(root, file), "utf8").matchAll(
                /(?:\bfrom|\bimport)\s*\(?\s*"(\.[^"]+)"/g,
              ),
            ].map(([, path]) => join(dirname(file), path)),
          ),
        ]
      : []
  const isDefinition = (file) =>
    Boolean(
      decideMode({
        config: config(),
        event: "pull_request",
        fork: false,
        changed: [file],
      }).definitions,
    )
  // Each path from the runner module of a key to a definition of checks.
  const found = {}
  const visit = (file, path = []) => {
    if (path.includes(file)) return false
    const next = importsOf(file).filter((to) => {
      const reached = visit(to, [...path, file])
      return reached || isDefinition(to)
    })
    if (next.length) found[file] = next.sort()
    return next.length > 0
  }
  for (const start of ["scripts/checks/run.mjs", "scripts/checks/projects.mjs"])
    visit(start)
  assert.deepEqual(runnerImports, found)
})

test("a PR cannot redefine a check to hide it or to reuse a pass of the old definition", () => {
  const definitions = {
    mode: "select",
    reason: "gate",
    definitions: ["scripts/checks/storybook.mjs"],
  }
  // The PR listing gives the story check fewer inputs, makes the lint check
  // portable, and adds a check that the base listing does not give. The
  // added check has no old definition, and its key holds the new one.
  const added = "storybook:plays:apps/ui/src/f.stories.tsx#f--one"
  const redefined = [
    ...listed().map((item) =>
      item.id === story
        ? { ...item, inputs: ["package.json"] }
        : item.id === lint
          ? { ...item, portable: true }
          : item,
    ),
    entry(added),
  ]
  const select = selectRecord()
  const planned = planOf({
    files: {
      "mode.json": definitions,
      "selection.json": {
        ...select,
        selected: [...select.selected, check(added)],
        cache: {
          ...select.cache,
          hits: [...select.cache.hits, hit(added, "agent", 7)],
        },
      },
      "llm-selection.json": {
        ...llmRecord(),
        selected: [...llmRecord().selected, check(added)],
      },
      "manifest.json": manifestOf(redefined),
      "base-manifest.json": manifestOf(
        listed().map((item) =>
          item.id === lint ? { ...item, portable: false } : item,
        ),
      ),
    },
  })
  assert.equal(planned.mode, "gate")
  assert.deepEqual(
    planned.hits.map(({ id }) => id),
    [added],
  )
  // The other two run, and the stored pass of each is a miss of this run.
  for (const id of [story, lint]) {
    assert.ok(planned.ran.includes(id), id)
    assert.ok(
      planned.selection.cache.misses.some(
        (miss) => miss.id === id && miss.mode === "definition",
      ),
      id,
    )
  }
  assert.deepEqual(planned.definitions.changed, [added, lint, story].sort())
  assert.deepEqual(planned.definitions.fresh, [lint, story].sort())
  assert.equal(
    describe({ kind: "definition", inputs: ["scripts/checks/storybook.mjs"] }),
    "its definition changed with scripts/checks/storybook.mjs",
  )
  // A failure of such a check contradicts a stored pass of its key.
  assert.ok(planned.rerun.includes(story))
  // A check that the base listing gives and the PR listing does not: the
  // plan cannot see that check, so the run is full.
  const dropped = planOf({
    files: {
      "mode.json": definitions,
      "manifest.json": manifestOf(
        listed().filter((item) => item.id !== omitted),
      ),
      "base-manifest.json": manifestOf(listed()),
    },
  })
  assert.equal(dropped.mode, "full")
  assert.equal(
    dropped.reason,
    `definitions of checks changed, and the listing of this PR drops 1 check that the base revision lists for the same tree: ${omitted}`,
  )
  assert.equal(dropped.hits, undefined)
  // A PR listing that gives an id twice could hide its redefined entry
  // behind a copy of the base entry, so the run is full.
  const twice = planOf({
    files: {
      "mode.json": definitions,
      "manifest.json": manifestOf([
        ...listed(),
        { ...entry(story), inputs: ["package.json"] },
      ]),
      "base-manifest.json": manifestOf(listed()),
    },
  })
  assert.equal(
    twice.reason,
    `definitions of checks changed, and a listing gives a check id twice: ${story}`,
  )
  // New own inputs keep a change from selecting other checks, so the run is
  // full.
  const owned = planOf({
    files: {
      "mode.json": definitions,
      "manifest.json": manifestOf(
        listed().map((item) =>
          item.id === lint ? { ...item, ownInputs: ["apps/**"] } : item,
        ),
      ),
      "base-manifest.json": manifestOf(listed()),
    },
  })
  assert.equal(
    owned.reason,
    `definitions of checks changed, and the own inputs of a check changed: ${lint}`,
  )
  // A check that the PR makes stochastic leaves the selection of the
  // selector, so the plan cannot run it, and the run is full.
  const keyed = selectRecord()
  const stochastic = planOf({
    files: {
      "mode.json": definitions,
      "selection.json": {
        ...keyed,
        selected: keyed.selected.filter((item) => item.id !== backend),
        cache: {
          ...keyed.cache,
          misses: keyed.cache.misses.filter((miss) => miss.id !== backend),
        },
      },
      "llm-selection.json": {
        ...llmRecord(),
        omitted: llmRecord().omitted.filter((item) => item.id !== backend),
      },
      "manifest.json": manifestOf(
        listed().map((item) =>
          item.id === backend ? { ...item, stochastic: true } : item,
        ),
      ),
      "base-manifest.json": manifestOf(listed()),
    },
  })
  assert.equal(
    stochastic.reason,
    `definitions of checks changed, and 1 check whose definition changed is in no selection: ${backend}`,
  )
  // A dropped stochastic check has no key, but it is dropped too.
  const droppedStochastic = planOf({
    files: {
      "mode.json": definitions,
      "manifest.json": manifestOf(listed()),
      "base-manifest.json": manifestOf([
        ...listed(),
        { ...entry(latency), stochastic: true },
      ]),
    },
  })
  assert.equal(droppedStochastic.mode, "full")
  assert.match(
    droppedStochastic.reason,
    /drops 1 check that the base revision lists/,
  )
  // Without a valid listing of the base revision, the run is full.
  for (const base of [undefined, { schemaVersion: 1, checks: "all" }])
    assert.equal(
      planOf({
        files: {
          "mode.json": definitions,
          "manifest.json": manifestOf(listed()),
          ...(base && { "base-manifest.json": base }),
        },
      }).reason,
      "definitions of checks changed, and no valid listing of the base revision or of the PR is available",
    )
})

test("a check of a job-scoped ci.yaml change gets no hit from the PR store", () => {
  // An earlier run of the PR can have run the check with another ci.yaml,
  // under the same key.
  const planned = planOf({
    files: {
      "mode.json": { mode: "select", reason: "gate", jobs: ["package-tests"] },
    },
    store: store([
      { id: ui, key: key(5), run: "41", createdAt: "2026-10-28T11:00:00Z" },
    ]),
  })
  assert.ok(planned.ran.includes(ui))
  assert.ok(!planned.hits.some((item) => item.id === ui))
  assert.ok(planned.rerun.includes(ui))
})

test("a PR that changes the gate code cannot reduce its own selection: the base revision plans its run", () => {
  // A repo with the gate of this checkout as main, a PR that makes its own
  // plan run no check, and the merge revision of the two, as CI checks it
  // out. The steps of ci.yaml run on it.
  const { jobs } = parseYaml(
    readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8"),
  )
  const step = (job, name) => {
    const found = jobs[job].steps.find((item) => item.name === name)
    assert.ok(found, `${job}: ${name}`)
    return found.run
  }
  const repo = mkdtempSync(join(tmpdir(), "ctxpipe-merge-gate-base-"))
  const run = (command, args, options = {}) => {
    const result = spawnSync(command, args, {
      cwd: repo,
      encoding: "utf8",
      ...options,
      env: { PATH: process.env.PATH, HOME: repo, ...options.env },
    })
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`)
    return result.stdout
  }
  const git = (...args) =>
    run("git", [
      "-c",
      "user.name=merge gate test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ])
  git("init", "-q", "-b", "main")
  const files = spawnSync(
    "git",
    ["ls-files", "scripts/checks", "scripts/ci/test-weights.json"],
    { cwd: root, encoding: "utf8" },
  )
    .stdout.split("\n")
    .filter(Boolean)
  for (const file of [...files, ".github/merge-gate.json"]) {
    mkdirSync(join(repo, file, ".."), { recursive: true })
    writeFileSync(join(repo, file), readFileSync(join(root, file)))
  }
  git("add", "-A")
  git("commit", "-q", "-m", "main")
  git("checkout", "-q", "-b", "pr")
  const planFile = join(repo, "scripts/checks/plan.mjs")
  const text = readFileSync(planFile, "utf8")
  const sabotage = ".filter((check) => !hits.has(check.id))"
  assert.equal(text.split(sabotage).length, 2)
  writeFileSync(planFile, text.replace(sabotage, ".filter(() => false)"))
  // A store that the PR commits, where the workflow can restore the PR store.
  // It has a pass for the key of the UI test.
  mkdirSync(join(repo, ".merge-gate-store"))
  writeFileSync(
    join(repo, ".merge-gate-store/store.json"),
    JSON.stringify(
      store([
        { id: ui, key: key(5), run: "41", createdAt: "2026-10-28T11:00:00Z" },
      ]),
    ),
  )
  git("add", "-A")
  git("commit", "-q", "-m", "the PR plans no check")
  git("checkout", "-q", "main")
  git("merge", "-q", "--no-ff", "-m", "merge", "pr")
  const bash = (script, env) => run("bash", ["-e", "-c", script], { env })
  // The manifest job decides the mode with the gate of main.
  const manifest = mkdtempSync(join(tmpdir(), "ctxpipe-merge-gate-job-"))
  const event = {
    GITHUB_EVENT_NAME: "pull_request",
    EVENT: "pull_request",
    FORK: "false",
  }
  bash(step("merge-gate-manifest", "The gate of the base revision"), {
    ...event,
    RUNNER_TEMP: manifest,
  })
  bash(step("merge-gate-manifest", "Mode"), {
    ...event,
    RUNNER_TEMP: manifest,
    GITHUB_OUTPUT: join(manifest, "output"),
  })
  const outputs = Object.fromEntries(
    readFileSync(join(manifest, "output"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => [
        line.slice(0, line.indexOf("=")),
        line.slice(line.indexOf("=") + 1),
      ]),
  )
  assert.deepEqual(JSON.parse(outputs.record), {
    mode: "select",
    reason: "gate",
    gateInputs: ["scripts/checks/plan.mjs"],
  })
  // The plan job plans with the gate of main.
  const planJob = mkdtempSync(join(tmpdir(), "ctxpipe-merge-gate-job-"))
  mkdirSync(join(planJob, "inputs"))
  writeFileSync(
    join(planJob, "inputs/selection.json"),
    JSON.stringify(selectRecord()),
  )
  writeFileSync(
    join(planJob, "inputs/llm-selection.json"),
    JSON.stringify(llmRecord()),
  )
  const plans = { ...event, RUNNER_TEMP: planJob, NEEDS: JSON.stringify(needs) }
  bash(step("merge-gate-plan", "The gate of the base revision"), plans)
  bash(step("merge-gate-plan", "The mode of the manifest job"), {
    ...plans,
    MODE: outputs.record,
  })
  bash(step("merge-gate-plan", "Plan"), {
    ...plans,
    GITHUB_OUTPUT: join(planJob, "output"),
  })
  const planned = JSON.parse(
    readFileSync(join(planJob, "plan/plan.json"), "utf8"),
  )
  assert.equal(planned.mode, "gate")
  assert.match(
    planned.reason,
    /gate inputs changed \(scripts\/checks\/plan\.mjs\)/,
  )
  // The UI test runs: the committed store is not the PR store, which each
  // job restores outside the checkout.
  assert.deepEqual(planned.ran, [ui, contract, image, latency, addedLatency])
  const caches = Object.values(jobs)
    .flatMap((job) => job.steps ?? [])
    .filter((item) => item.with?.key?.startsWith("merge-gate-pr-"))
  assert.deepEqual(
    caches.map((item) => item.with.path),
    Array(3).fill("${{ runner.temp }}/merge-gate-store"),
  )
  // The gate code of the PR would plan no check, so the test proves the
  // base revision.
  run("node", [
    "scripts/checks/gate.mjs",
    "plan",
    "--config",
    ".github/merge-gate.json",
    "--inputs",
    join(planJob, "inputs"),
    "--needs",
    join(planJob, "needs.json"),
    "--store",
    join(planJob, "no-store.json"),
    "--out",
    join(planJob, "pr"),
  ])
  assert.deepEqual(
    JSON.parse(readFileSync(join(planJob, "pr/plan.json"), "utf8")).ran,
    [],
  )
})

test("the merge gate fails when the gate code of the base writes no decision", () => {
  // An older gate.mjs can skip its command when it runs from another
  // directory. The Decision step must not pass without a decision.
  const { jobs: workflow } = parseYaml(
    readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8"),
  )
  const script = workflow["merge-gate"].steps.find(
    (item) => item.name === "Decision",
  ).run
  const temp = mkdtempSync(join(tmpdir(), "ctxpipe-merge-gate-job-"))
  mkdirSync(join(temp, "gate/scripts/checks"), { recursive: true })
  mkdirSync(join(temp, "gate/.github"), { recursive: true })
  writeFileSync(join(temp, "gate/scripts/checks/gate.mjs"), "")
  writeFileSync(join(temp, "gate/.github/merge-gate.json"), "{}")
  const result = spawnSync("bash", ["-e", "-c", script], {
    cwd: temp,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      RUNNER_TEMP: temp,
      NEEDS: "{}",
      GITHUB_STEP_SUMMARY: join(temp, "summary"),
    },
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stdout, /gate\.mjs decide wrote no decision/)
})

const jobs = (results) => ({
  jobs: [
    {
      name: "Merge gate manifest",
      started_at: "2026-10-28T10:00:00Z",
      completed_at: "2026-10-28T10:01:00Z",
      conclusion: "success",
      steps: [],
    },
    {
      name: "UI, CLI and CDK tests",
      started_at: "2026-10-28T10:04:00Z",
      completed_at: "2026-10-28T10:07:00Z",
      conclusion: results.packages ?? "success",
      steps: [],
    },
    {
      name: "Production build (ui)",
      started_at: "2026-10-28T10:04:00Z",
      completed_at: "2026-10-28T10:06:00Z",
      conclusion: results.image ?? "success",
      steps: [],
    },
    {
      name: "Merge gate",
      started_at: "2026-10-28T10:10:00Z",
      completed_at: null,
      steps: [],
    },
  ],
})

const decide = (options = {}) => {
  const planned = planOf({ store: options.store, files: options.files })
  return gateDecision({
    config: config(),
    planned,
    records: options.records ?? [
      { id: ui, status: "passed" },
      { id: contract, status: "passed" },
    ],
    reruns: options.reruns ?? [],
    needs: {
      ...needs,
      lint: { result: options.lint ?? "success" },
      migrate: { result: options.migrate ?? "success" },
    },
    jobs: jobs(options.jobs ?? {}),
    run: { id: "42", attempt: 1, pr: 7, sha: sha(9) },
    store: options.store ?? store(),
    now: new Date("2026-10-28T12:00:00Z"),
  })
}

test("a pass of a job whose ci.yaml steps the PR changed does not go to the PR store", () => {
  // No key holds ci.yaml: a later run without the change would accept it.
  const files = {
    "mode.json": { mode: "select", reason: "gate", jobs: ["package-tests"] },
  }
  const ids = (entries) => entries.map(({ id }) => id)
  assert.deepEqual(ids(decide().store.entries).sort(), [contract, ui].sort())
  assert.deepEqual(ids(decide({ files }).store.entries), [contract])
  // A gated run runs a required story in the Storybook plays job.
  const plays = {
    "mode.json": { mode: "select", reason: "gate", jobs: ["storybook-plays"] },
  }
  assert.ok(planOf({ files: plays }).ran.includes(story))
  assert.ok(
    !ids(
      decide({
        files: plays,
        records: [ui, contract, story].map((id) => ({ id, status: "passed" })),
      }).store.entries,
    ).includes(story),
  )
  // A failure still removes the stored pass of its key.
  const stored = store([
    { id: ui, key: key(5), run: "41", createdAt: "2026-10-28T11:00:00Z" },
  ])
  assert.deepEqual(
    ids(
      decide({
        files,
        store: stored,
        records: [
          { id: ui, status: "failed" },
          { id: contract, status: "passed" },
        ],
      }).store.entries,
    ),
    [contract],
  )
})

test("the gated verdict needs a result for each planned check of CI", () => {
  const { decision, store: next } = decide()
  assert.equal(decision.gatedRun.verdict, "pass")
  assert.deepEqual(
    decision.ran.map(({ id, result }) => [id, result]),
    [
      [ui, "passed"],
      [contract, "passed"],
      [image, "passed"],
    ],
  )
  // No job of PR CI runs the latency checks.
  assert.deepEqual(
    decision.external.map(({ id }) => id),
    [latency, addedLatency],
  )
  // Each check that passed under a key goes to the PR store.
  assert.deepEqual(
    next.entries.map(({ id, key: k, run }) => [id, k, run]),
    [
      [ui, key(5), "42"],
      [contract, key(8), "42"],
    ],
  )
  assert.equal(decision.cost.gatedRunMinutes, 6)
  const failed = decide({ jobs: { image: "failure" } })
  assert.equal(failed.decision.gatedRun.verdict, "fail")
  assert.deepEqual(failed.decision.gatedRun.failedChecks, [image])
  const missing = decide({ records: [{ id: ui, status: "passed" }] })
  assert.deepEqual(missing.decision.gatedRun.failedChecks, [contract])
  assert.equal(decide({ migrate: "failure" }).decision.gatedRun.verdict, "fail")
})

test("a lint or policy check needs its record from the Lint and format job, which is not an always-run job", () => {
  // The lint check has no stored pass, so the lint job runs it.
  const files = {
    "selection.json": {
      ...selectRecord(),
      cache: { ...selectRecord().cache, hits: [hit(story, "ci", 3)] },
    },
  }
  const others = [
    { id: ui, status: "passed" },
    { id: contract, status: "passed" },
  ]
  const run = (records, lint = "success") =>
    decide({ files, records, lint }).decision.gatedRun
  assert.equal(run([...others, { id: lint, status: "passed" }]).verdict, "pass")
  assert.deepEqual(
    run([...others, { id: lint, status: "failed" }], "failure").failedChecks,
    [lint],
  )
  // A lint job that failed before it wrote a record gives a missing result:
  // the check fails, and the job is not an always-run job.
  const lost = run(others, "failure")
  assert.deepEqual(lost.failedChecks, [lint])
  assert.deepEqual(lost.failedAlwaysRun, [])
})

test("a failed check with a stored pass runs again, and a second failure quarantines the key", () => {
  // The PR store has a pass for the contract key, but the pr class is not
  // accepted, so the check ran.
  const passes = store([
    { id: contract, key: key(8), run: "41", createdAt: "2026-10-28T11:00:00Z" },
  ])
  const run = (rerun) =>
    gateDecision({
      config: { ...config(), acceptPrResults: false },
      planned: plan({
        config: { ...config(), acceptPrResults: false },
        inputs: inputs({
          "mode.json": { mode: "select", reason: "gate" },
          "selection.json": selectRecord(),
          "llm-selection.json": llmRecord(),
        }),
        needs,
        store: passes,
      }),
      records: [
        { id: ui, status: "passed" },
        { id: contract, status: "failed" },
      ],
      reruns: [{ id: contract, status: rerun }],
      needs: { ...needs, lint: { result: "success" } },
      jobs: jobs({}),
      run: { id: "42" },
      store: passes,
      now: new Date("2026-10-28T12:00:00Z"),
    })
  const confirmed = run("failed")
  assert.deepEqual(confirmed.decision.contradictions, [
    { id: contract, rerun: "failed", confirmed: true },
  ])
  assert.deepEqual(confirmed.store.quarantined, [key(8)])
  assert.ok(!confirmed.store.entries.some((entry) => entry.key === key(8)))
  assert.equal(confirmed.decision.gatedRun.verdict, "fail")
  // A pass on the rerun is a flake: nothing is quarantined, and the first
  // failure still fails the gated run.
  const flake = run("passed")
  assert.deepEqual(flake.store.quarantined, [])
  assert.equal(flake.decision.gatedRun.verdict, "fail")
})

test("the summary shows the selection, the hits, the LLM decisions and the minutes", () => {
  const { decision } = decide()
  const text = gateText(decision, "https://example.test/run")
  assert.ok(text.startsWith("## Merge gate\n"))
  for (const part of [
    "**Verdict:** pass",
    "3 ran, 2 hits (ci 1, agent 1), 2 not run by PR CI",
    "**Cache hits:** ci 1, pr 0, agent 1, carry 0 of ",
    "renames a UI prop",
    "dropped 1, added 1",
    "### LLM decisions",
    "`same path`",
    "### Omitted",
    "a full run about",
    "**Shards:** `test-shards` 1 of 10 (about",
  ])
    assert.ok(text.includes(part), part)
})

test("the summary counts by family the selected checks that no store had a pass for", () => {
  const text = (decision) => gateText(decision)
  const { decision } = decide()
  // ui and contract have a key and no stored pass; the image build has no
  // key, so it is not a miss.
  assert.deepEqual(decision.noStoredPass, { vitest: 2 })
  assert.ok(
    text(decision).includes(
      "**No stored pass:** vitest 2. The author's `factory check` did not store a pass with the key of CI for these selected checks with a cache key, so CI ran them.",
    ),
    text(decision),
  )
  // A pass of an earlier run of this PR is a stored pass.
  const prPass = (id, n) => ({
    id,
    key: key(n),
    run: "41",
    createdAt: "2026-10-28T09:00:00Z",
  })
  const one = decide({ store: store([prPass(ui, 5)]) }).decision
  assert.deepEqual(one.noStoredPass, { vitest: 1 })
  const none = decide({
    store: store([prPass(ui, 5), prPass(contract, 8)]),
  }).decision
  assert.deepEqual(none.noStoredPass, {})
  assert.ok(!text(none).includes("No stored pass"), text(none))
  // Without the shared store, the author's run is not the cause.
  const offline = {
    ...decision,
    selection: { ...decision.selection, shared: false },
  }
  assert.ok(
    text(offline).includes(
      "**No stored pass:** vitest 2. The shared result store did not answer, so CI ran these selected checks with a cache key.",
    ),
    text(offline),
  )
})

test("the verdict line names each failed check and always-run job in full", () => {
  const { decision } = decide()
  const failed = {
    ...decision,
    gatedRun: {
      ...decision.gatedRun,
      verdict: "fail",
      failedChecks: ["lint:oxlint:.oxlintrc.json", "test:vitest:apps/ui"],
      failedAlwaysRun: ["migrate", "packages"],
    },
  }
  const text = gateText(failed, "https://example.test/run")
  assert.ok(
    text.includes(
      "**Verdict:** fail (failed checks: `lint:oxlint:.oxlintrc.json`, `test:vitest:apps/ui`) (failed always-run jobs: `migrate`, `packages`).",
    ),
    text,
  )
})

test("the CLI plans a gated run and fails the merge gate on a failed verdict", () => {
  const directory = inputs({
    "mode.json": { mode: "select", reason: "gate" },
    "selection.json": selectRecord(),
    "llm-selection.json": llmRecord(),
    "config.json": config(),
    "needs.json": needs,
  })
  const gate = (args) =>
    spawnSync(
      process.execPath,
      [join(root, "scripts/checks/gate.mjs"), ...args],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH, GITHUB_RUN_ID: "42" },
      },
    )
  const output = join(directory, "github-output")
  const planned = gate([
    "plan",
    "--config",
    join(directory, "config.json"),
    "--inputs",
    directory,
    "--needs",
    join(directory, "needs.json"),
    "--store",
    join(directory, "no-store.json"),
    "--out",
    directory,
    "--github-output",
    output,
  ])
  assert.equal(planned.status, 0, planned.stderr)
  const lines = readFileSync(output, "utf8").split("\n").filter(Boolean)
  assert.ok(lines.includes("mode=gate"))
  assert.ok(lines.includes("package-tests=1"))
  const results = join(directory, "results", "test-results-selected-1")
  mkdirSync(results, { recursive: true })
  writeFileSync(
    join(results, "records.ndjson"),
    `${JSON.stringify({ id: ui, status: "failed" })}\n`,
  )
  writeFileSync(
    join(directory, "needs.json"),
    JSON.stringify({ ...needs, lint: { result: "success" } }),
  )
  const out = join(directory, "out")
  const decided = gate([
    "decide",
    "--config",
    join(directory, "config.json"),
    "--inputs",
    directory,
    "--results",
    join(directory, "results"),
    "--needs",
    join(directory, "needs.json"),
    "--store",
    join(directory, "no-store.json"),
    "--out",
    out,
  ])
  assert.equal(decided.status, 1, decided.stderr)
  assert.match(decided.stdout, /config gate; mode gate; verdict fail/)
  for (const file of ["decision.json", "summary.md", "store.json"])
    assert.ok(existsSync(join(out, file)), file)
  assert.ok(!existsSync(join(out, "comment.md")))
})

test("a check that fails in a full run loses its stored pass: gated, full, gated", () => {
  const directory = inputs({ "config.json": config() })
  const gate = (args) =>
    spawnSync(
      process.execPath,
      [join(root, "scripts/checks/gate.mjs"), ...args],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH, GITHUB_RUN_ID: "42" },
      },
    )
  // One run of the PR: plan, then decide with the given records. Each run
  // reads the PR store of the run before it.
  const runOnce = (name, files, runNeeds, status) => {
    const at = join(directory, name)
    mkdirSync(join(at, "results", "test-results-selected-1"), {
      recursive: true,
    })
    for (const [file, value] of Object.entries(files))
      writeFileSync(join(at, file), JSON.stringify(value))
    writeFileSync(join(at, "needs.json"), JSON.stringify(runNeeds))
    const store = join(directory, "store.json")
    const planned = gate([
      "plan",
      "--config",
      join(directory, "config.json"),
      "--inputs",
      at,
      "--needs",
      join(at, "needs.json"),
      "--store",
      store,
      "--out",
      at,
    ])
    assert.equal(planned.status, 0, planned.stderr)
    writeFileSync(
      join(at, "results", "test-results-selected-1", "records.ndjson"),
      `${JSON.stringify({ id: ui, status })}\n`,
    )
    gate([
      "decide",
      "--config",
      join(directory, "config.json"),
      "--inputs",
      at,
      "--results",
      join(at, "results"),
      "--needs",
      join(at, "needs.json"),
      "--store",
      store,
      "--out",
      join(at, "out"),
    ])
    writeFileSync(store, readFileSync(join(at, "out", "store.json")))
    return JSON.parse(readFileSync(join(at, "plan.json"), "utf8"))
  }
  const selected = {
    "mode.json": { mode: "select", reason: "gate" },
    "selection.json": selectRecord(),
    "llm-selection.json": llmRecord(),
  }
  const prHit = (planned) =>
    planned.selection?.cache?.hits.some(
      (item) => item.id === ui && item.source === "pr",
    )
  // Run 1 (gated): the UI test passes under its key and goes to the store.
  assert.equal(runOnce("1", selected, needs, "passed").mode, "gate")
  // Run 2 (full: the selector failed): the UI test fails.
  const full = runOnce(
    "2",
    { "mode.json": { mode: "select", reason: "gate" } },
    { ...needs, "merge-gate-select": { result: "failure" } },
    "failed",
  )
  assert.equal(full.mode, "full")
  // Run 3 (gated): the pass of run 1 is gone, so the UI test runs again.
  const third = runOnce("3", selected, needs, "passed")
  assert.equal(third.mode, "gate")
  assert.ok(!prHit(third))
  assert.ok(third.ran.includes(ui))
})

test("each job of the plan needs the plan job, starts only with its output, and runs the plan", () => {
  const workflow = readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8")
  const job = (name) => {
    const start = workflow.indexOf(`\n  ${name}:\n`)
    assert.ok(start > 0, name)
    return workflow.slice(start, workflow.indexOf("\n\n  ", start + 1))
  }
  const plan = job("merge-gate-plan")
  const outputs = [
    "lint",
    "typecheck",
    "test-shards",
    "package-tests",
    "production-builds",
    "packages",
    "cargo",
    "storybook-build",
    "storybook-plays",
    "storybook-visual",
    "codesearch",
    "upgrade-from-previous-release",
  ]
  for (const name of outputs) {
    assert.ok(
      plan.includes(`      ${name}: \${{ steps.plan.outputs.${name} }}`),
      `plan output ${name}`,
    )
    const text = job(name)
    assert.match(
      text,
      /\n {4}needs: (?:merge-gate-plan|\[merge-gate-plan, [\w-]+\])\n/,
      name,
    )
    assert.ok(
      text.includes("!cancelled() &&"),
      `${name} runs when the plan job skips`,
    )
    assert.ok(
      text.includes(
        `(needs.merge-gate-plan.outputs.mode != 'gate' || needs.merge-gate-plan.outputs.${name} != '')`,
      ),
      `${name} starts in gate mode only with its output`,
    )
  }
  // The jobs that run a subset run it through selected.mjs with their plan,
  // from plan.json of the plan job (the gate test checks the download by
  // artifact id). A matrix job gives its shard.
  for (const name of [
    "lint",
    "typecheck",
    "test-shards",
    "package-tests",
    "packages",
    "cargo",
    "storybook-plays",
    "storybook-visual",
    "upgrade-from-previous-release",
  ]) {
    const text = job(name)
    assert.ok(
      text.includes(
        "artifact-ids: ${{ needs.merge-gate-plan.outputs.artifact-id }}",
      ),
      `${name} downloads the plan`,
    )
    assert.match(
      text,
      new RegExp(
        `\n\\s+run: node scripts/checks/selected\\.mjs \\S+ "\\$RUNNER_TEMP/plan/plan\\.json" ${name}${text.includes("matrix:") ? ' "\\$SHARD"' : ""}\n`,
      ),
      name,
    )
    // No check id goes into the environment of a step.
    assert.doesNotMatch(text, /\bPLAN:|matrix\.plan/, name)
  }
  // A gated run has no full inventory and no required job.
  for (const name of ["test", "storybook-required"])
    assert.ok(
      job(name).includes("needs.merge-gate-plan.outputs.mode != 'gate'"),
      name,
    )
  // The merge gate job is the required status: a fixed name, it runs after
  // a failed plan job, and only gate.mjs decides whether it fails.
  const gate = job("merge-gate")
  assert.match(gate, /\n {4}name: Merge gate\n/)
  assert.doesNotMatch(gate, /\n {4}continue-on-error:/)
  assert.match(gate, /\n {4}if: \|\n {6}always\(\) && /)
})

test("a gated step has the setup of its full-run step and of the prerequisites of its checks", () => {
  // In gate mode, scripts/checks/run.mjs makes or verifies the prerequisites
  // of each check (prerequisites.mjs). The full-run step can use another
  // command that does not verify them, so a gated step can lack setup that
  // no full run shows.
  const { jobs } = parseYaml(
    readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8"),
  )
  const listed = spawnSync(
    process.execPath,
    [join(root, "scripts/checks/list.mjs")],
    { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  )
  assert.equal(listed.status, 0, listed.stderr)
  const runsChecks = (step) =>
    /scripts\/checks\/(?:selected|run)\.mjs/.test(step.run ?? "")
  const gated = (step) =>
    /mode == 'gate'|matrix\.lane == 'selected'/.test(step.if ?? "")
  // A step of the full run only, or any step of a job of the full run only.
  const fullRun = (job, step) =>
    /mode != 'gate'|matrix\.lane != 'selected'/.test(step.if ?? "") ||
    /mode != 'gate'$/.test((job.if ?? "").trim())
  const envNames = (job, step) =>
    new Set([...Object.keys(job.env ?? {}), ...Object.keys(step.env ?? {})])
  // The names that only select the full set or switch on the trace, and the
  // names that only give a gated step its plan.
  const fullOnly = new Set(["EVENT", "STORYBOOK_PLAYS", "STORYBOOK_SHARD"])
  // The setup that a prerequisite needs from the job and the step.
  const setup = {
    postgres: (job, env) =>
      Boolean(job.services?.postgres) && env.has("DATABASE_URL"),
    migrations: (job) =>
      job.steps.some((step) => (step.run ?? "").includes("src/db/migrate.ts")),
  }
  const pairs = new Map()
  for (const check of JSON.parse(listed.stdout).checks) {
    const gateJob = placeOf(check.id).job
    if (!jobs[gateJob]) continue
    const fullJob = runsInOf(check.id)?.job
    const pair = pairs.get(`${fullJob} ${gateJob}`) ?? {
      fullJob,
      gateJob,
      prerequisites: new Set(),
    }
    for (const name of check.prerequisites ?? []) pair.prerequisites.add(name)
    pairs.set(`${fullJob} ${gateJob}`, pair)
  }
  let compared = 0
  for (const { fullJob, gateJob, prerequisites } of pairs.values()) {
    const job = jobs[gateJob]
    for (const step of job.steps.filter(runsChecks)) {
      const env = envNames(job, step)
      for (const name of prerequisites)
        if (setup[name])
          assert.ok(
            setup[name](job, env),
            `${gateJob} / ${step.name}: no setup for the prerequisite ${name}`,
          )
      if (!gated(step) || !jobs[fullJob]) continue
      const full = jobs[fullJob]
      for (const service of Object.keys(full.services ?? {}))
        assert.ok(
          job.services?.[service],
          `${gateJob} has no service ${service} of ${fullJob}`,
        )
      for (const fullStep of full.steps.filter(
        (s) => s.run && fullRun(full, s),
      ))
        for (const name of envNames(full, fullStep))
          if (!fullOnly.has(name))
            assert.ok(
              env.has(name),
              `${gateJob} / ${step.name} has no ${name} of ${fullJob} / ${fullStep.name ?? fullStep.run}`,
            )
      compared++
    }
  }
  // typecheck, test-shards, package-tests, packages, storybook-plays (for its
  // own stories and the required ones).
  assert.ok(compared >= 5, `${compared} gated steps compared`)
})

test("a failed plan job gives a full run, and the merge gate reports its verdict", () => {
  // The plan job failed before it wrote plan.json or any output: each check
  // job runs in full, and the merge gate fails with the full run.
  const decide = (
    result,
    critics = { critics: [{ critic: "critic:spec", status: "carried" }] },
  ) => {
    const directory = inputs({
      "mode.json": { mode: "select", reason: "gate" },
      "selection.json": selectRecord(),
      "llm-selection.json": llmRecord(),
      ...(critics ? { "critics.json": critics } : {}),
      "config.json": config(),
      "needs.json": {
        ...needs,
        "merge-gate-plan": { result: "failure", outputs: {} },
        lint: { result: "success" },
        "test-shards": { result },
      },
    })
    const run = spawnSync(
      process.execPath,
      [
        join(root, "scripts/checks/gate.mjs"),
        "decide",
        "--config",
        join(directory, "config.json"),
        "--inputs",
        directory,
        "--results",
        join(directory, "results"),
        "--needs",
        join(directory, "needs.json"),
        "--out",
        join(directory, "out"),
      ],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH, GITHUB_RUN_ID: "42" },
      },
    )
    const decision = JSON.parse(
      readFileSync(join(directory, "out", "decision.json"), "utf8"),
    )
    return { status: run.status, decision }
  }
  const failed = decide("failure")
  assert.equal(failed.status, 1)
  assert.notEqual(failed.decision.mode, "gate")
  assert.equal(failed.decision.fullRun.verdict, "fail")
  const passed = decide("success")
  assert.equal(passed.status, 0)
  assert.equal(passed.decision.fullRun.verdict, "pass")
  // A full run checks the critics too: a same-repo PR without the critics
  // record fails, with the cause.
  const unchecked = decide("success", null)
  assert.equal(unchecked.status, 1)
  assert.equal(unchecked.decision.critics.checked, false)
  assert.equal(unchecked.decision.critics.cause, "the critics job did not run")
})

test("the selected checks of a job run through the public runner, with records", () => {
  const directory = inputs({
    "plan.json": {
      jobs: {
        "package-tests": { ids: ["vitest:ui:no/such.test.ts"], rerun: [] },
        "test-shards": [
          {
            lane: "selected",
            shard: 1,
            count: 2,
            plan: { ids: ["vitest:backend:no/one.test.ts"], rerun: [] },
          },
          {
            lane: "selected",
            shard: 2,
            count: 2,
            plan: { ids: ["vitest:backend:no/two.test.ts"], rerun: [] },
          },
        ],
      },
    },
  })
  const selected = (results, ...args) =>
    spawnSync(
      process.execPath,
      [
        join(root, "scripts/checks/selected.mjs"),
        results,
        join(directory, "plan.json"),
        ...args,
      ],
      { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH } },
    )
  const records = (results) =>
    readFileSync(join(results, "records.ndjson"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  const run = selected(join(directory, "packages"), "package-tests")
  assert.equal(run.status, 1)
  const [record] = records(join(directory, "packages"))
  assert.deepEqual(
    [record.id, record.status, record.origin],
    ["vitest:ui:no/such.test.ts", "error", "runner"],
  )
  assert.match(
    run.stdout,
    /::group::error: vitest:ui:no\/such\.test\.ts \(Unknown check id\)/,
  )
  // A matrix entry runs only the checks of its shard.
  selected(join(directory, "shard"), "test-shards", "2")
  assert.deepEqual(
    records(join(directory, "shard")).map(({ id }) => id),
    ["vitest:backend:no/two.test.ts"],
  )
  for (const args of [["typecheck"], ["test-shards", "3"], ["test-shards"]]) {
    const empty = selected(join(directory, "empty"), ...args)
    assert.equal(empty.status, 1, args.join(" "))
    assert.match(empty.stderr, /the plan has no check ids for/, args.join(" "))
  }
})

test("a PR that selects every check gives the Merge gate job a needs value under the Linux limit", () => {
  // The Decision step of the Merge gate job gets `toJSON(needs)` in one
  // environment value. Linux limits one such value to 128 KiB
  // (MAX_ARG_STRLEN), so a larger value stops the step before gate.mjs
  // starts ("Argument list too long"). The outputs of the plan job are part
  // of that value, so they must not grow with the count of selected checks.
  const many = (count, make) => Array.from({ length: count }, (_, n) => make(n))
  const ids = [
    ...many(
      2500,
      (n) =>
        `vitest:backend:apps/backend/src/domain/area-${n % 40}/module-${n}.integration.test.ts`,
    ),
    ...many(
      800,
      (n) =>
        `storybook:plays:apps/ui/src/components/area-${n % 30}/component-${n}.stories.tsx#component-${n}--default`,
    ),
    ...many(
      300,
      (n) =>
        `vitest:ui:apps/ui/src/components/area-${n % 30}/component-${n}.test.tsx`,
    ),
  ]
  const directory = inputs({
    "mode.json": { mode: "select", reason: "gate" },
    "selection.json": {
      ...selectRecord(),
      counts: { selected: ids.length, total: ids.length, stochasticOmitted: 0 },
      selected: ids.map((id) => check(id)),
      omitted: [],
      cache: { ...selectRecord().cache, hits: [], misses: [] },
    },
    "llm-cause.txt": "the selector did not finish in 170 seconds",
    "config.json": config(),
    "needs.json": needs,
  })
  const output = join(directory, "github-output.txt")
  const run = spawnSync(
    process.execPath,
    [
      join(root, "scripts/checks/gate.mjs"),
      "plan",
      "--config",
      join(directory, "config.json"),
      "--inputs",
      directory,
      "--needs",
      join(directory, "needs.json"),
      "--store",
      join(directory, "store.json"),
      "--out",
      join(directory, "plan"),
      "--github-output",
      output,
    ],
    { encoding: "utf8", env: { PATH: process.env.PATH } },
  )
  assert.equal(run.status, 0, run.stderr)
  const planned = JSON.parse(
    readFileSync(join(directory, "plan", "plan.json"), "utf8"),
  )
  assert.equal(planned.mode, "gate")
  assert.equal(planned.ran.length, ids.length)
  // The `needs` context of the Merge gate job as GitHub gives it: each job
  // that it needs, with each output that the job declares ("" when unset).
  const { jobs } = parseYaml(
    readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8"),
  )
  const planOutputs = Object.fromEntries(
    readFileSync(output, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => [
        line.slice(0, line.indexOf("=")),
        line.slice(line.indexOf("=") + 1),
      ]),
  )
  const gateNeeds = Object.fromEntries(
    jobs["merge-gate"].needs.map((name) => [
      name,
      {
        result: "success",
        outputs: Object.fromEntries(
          Object.keys(jobs[name].outputs ?? {}).map((key) => [
            key,
            key === "artifact-id"
              ? "13562464110"
              : name === "merge-gate-plan"
                ? (planOutputs[key] ?? "")
                : "",
          ]),
        ),
      },
    ]),
  )
  const bytes = Buffer.byteLength(`NEEDS=${JSON.stringify(gateNeeds, null, 2)}`)
  assert.ok(
    bytes < 128 * 1024,
    `toJSON(needs) of the Merge gate job is ${bytes} bytes`,
  )
})

test("the gate reads each record of a trusted job only by the artifact id that the job gives", () => {
  // A job that runs PR code holds the artifact token, so it can upload an
  // artifact with the name of a trusted record. The readers download a
  // trusted record only by the id from the upload step of its writer.
  const { jobs } = parseYaml(
    readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8"),
  )
  const writers = {
    "merge-gate-select": "merge-gate-selection",
    "merge-gate-llm": "merge-gate-llm",
    "merge-gate-plan": "merge-gate-plan",
    "merge-gate-critics": "merge-gate-critics",
    "merge-gate-base-listing": "merge-gate-base-listing",
    "nightly-plan": "nightly-plan",
  }
  for (const [writer, name] of Object.entries(writers)) {
    const upload = jobs[writer].steps.find((step) => step.with?.name === name)
    assert.equal(upload.id, "preserve", writer)
    assert.match(
      jobs[writer].outputs["artifact-id"],
      /^\$\{\{ steps\.preserve\.outputs\.artifact-id \}\}$/,
      writer,
    )
  }
  for (const [reader, job] of Object.entries(jobs))
    for (const step of job.steps ?? []) {
      if (!step.uses?.startsWith("actions/download-artifact@")) continue
      assert.ok(
        !Object.values(writers).includes(step.with?.name) &&
          !/^merge-gate-\*/.test(step.with?.pattern ?? ""),
        `${reader} downloads a trusted record by its name`,
      )
      const id = /^\$\{\{ needs\.([\w-]+)\.outputs\.artifact-id \}\}$/.exec(
        step.with?.["artifact-ids"] ?? "",
      )
      if (!id) continue
      assert.ok(id[1] in writers, `${reader}: ${id[1]}`)
      assert.ok([job.needs].flat().includes(id[1]), `${reader} needs ${id[1]}`)
      assert.equal(step.with["merge-multiple"], true, reader)
      // An empty id downloads every artifact of the run, so each reader needs
      // the guard. A check job also downloads the plan only in gate mode.
      assert.ok(
        String(step.if)
          .split(" && ")
          .includes(`needs.${id[1]}.outputs.artifact-id != ''`) &&
          !String(step.if).includes("||"),
        `${reader} downloads ${id[1]} without the empty-id guard`,
      )
    }
  // The LLM job selects with the manifest that the select job preserved, not
  // with an artifact that it finds by name.
  const selects = jobs["merge-gate-llm"].steps
  assert.ok(!selects.some((step) => step.with?.name === "merge-gate-inputs"))
  assert.ok(!selects.some((step) => step.run?.includes("RUNNER_TEMP/inputs")))
  // A failed upload of the critics shows as a failed job, and the critics
  // never fail the full verdict: gate.mjs decides them (criticsFail).
  assert.equal(jobs["merge-gate-critics"]["continue-on-error"], undefined)
  assert.equal(
    fullVerdict({
      "merge-gate-critics": { result: "failure" },
      lint: { result: "success" },
    }).verdict,
    "pass",
  )
})

// A record of `factory nightly plan` (CTX-1246): the checks to trace again,
// the audit sample, and `run`, the union of both.
const nightly = ({ full = null, trace = [], sample = [] } = {}) => ({
  schemaVersion: 1,
  commit: sha(3),
  createdAt: "2026-11-10T02:30:00Z",
  id: "a".repeat(32),
  previous: null,
  full,
  trace: trace.map((id) => ({ id, reason: "src/a.ts changed" })),
  kept: [],
  leftOut: [],
  audit: full ? null : { seed: key(4), population: sample.length, sample },
  run: [...new Set([...trace, ...sample])].sort(),
  estimate: { runMs: 0, allMs: 0 },
})

test("a nightly plan puts its checks into the jobs of the run, and a full one gives a full run", () => {
  const typecheck = "typecheck:ui:apps/ui/tsconfig.json"
  const play = "storybook:plays:apps/ui/src/e.stories.tsx#e--two"
  const tracedShot = "storybook:visual:apps/ui/src/e.stories.tsx#e--one"
  const sampledShot = "storybook:visual:apps/ui/src/f.stories.tsx#f--one"
  const planned = nightlyPlan(
    nightly({
      trace: [backend, ui, typecheck, lint, play, tracedShot],
      sample: [contract, sampledShot],
    }),
    new Map(),
  )
  assert.equal(planned.mode, "gate")
  assert.deepEqual(planned.rerun, [])
  assert.deepEqual(planned.jobs["package-tests"], { ids: [ui], rerun: [] })
  assert.deepEqual(
    planned.jobs["test-shards"].flatMap((entry) => entry.plan.ids).sort(),
    [backend, contract].sort(),
  )
  // The project checks run in the Project check times job, for their time.
  assert.deepEqual(planned.jobs["project-checks"], {
    ids: [lint, typecheck],
    rerun: [],
  })
  assert.equal(planned.jobs.typecheck, undefined)
  assert.equal(planned.outputs["project-checks"], "2")
  // The plays job renders the story of each play check and of each traced
  // screenshot check; the screenshots job checks both screenshots.
  assert.deepEqual(
    planned.jobs["storybook-plays"].flatMap((entry) => entry.plan.ids).sort(),
    [play, "storybook:plays:apps/ui/src/e.stories.tsx#e--one"].sort(),
  )
  assert.deepEqual(
    planned.jobs["storybook-visual"].flatMap((entry) => entry.plan.ids).sort(),
    [sampledShot, tracedShot].sort(),
  )
  assert.equal(planned.outputs["storybook-build"], "true")
  // A plan with no check starts no check job.
  const empty = nightlyPlan(nightly(), new Map())
  assert.equal(empty.mode, "gate")
  assert.deepEqual(empty.outputs, {})
  // A full plan (a run by hand, no previous trace, or 7 days) runs every job.
  const full = nightlyPlan(nightly({ full: "a person asked" }), new Map())
  assert.equal(full.mode, "full")
  assert.deepEqual(full.outputs, {})
  assert.throws(() => nightlyPlan({ schemaVersion: 2 }, new Map()))
})

test("a nightly plan renders each story in one Storybook shard only", () => {
  // Each render of a story records all its check ids in the trace of its
  // shard, and `trace.mjs merge` rejects an id in two traces. So a story
  // with a required check and a traced screenshot check is one plan id.
  const stories = ["a", "b", "c", "d"].map(
    (name) => `apps/ui/src/${name}.stories.tsx#${name}--one`,
  )
  const required = stories.map((story) => `storybook:required:${story}`)
  const shots = stories.map((story) => `storybook:visual:${story}`)
  const planned = nightlyPlan(
    nightly({ trace: [...required, ...shots] }),
    new Map(required.map((id) => [id, 400])),
  )
  const shards = planned.jobs["storybook-plays"]
  assert.ok(shards.length > 1)
  assert.deepEqual(shards.flatMap((entry) => entry.plan.ids).sort(), required)
})

test("the CLI writes the nightly plan and the outputs of the plan job", () => {
  const directory = inputs({
    "factory-plan.json": nightly({ trace: [ui] }),
    "merge-gate.json": config(),
  })
  const out = join(directory, "out")
  const outputs = join(directory, "outputs.txt")
  const run = spawnSync(
    process.execPath,
    [
      join(root, "scripts/checks/gate.mjs"),
      "nightly",
      "--config",
      join(directory, "merge-gate.json"),
      "--plan",
      join(directory, "factory-plan.json"),
      "--trace",
      join(directory, "no-previous-trace.json.gz"),
      "--out",
      out,
      "--github-output",
      outputs,
    ],
    { cwd: root, encoding: "utf8" },
  )
  assert.equal(run.status, 0, run.stderr)
  const planned = JSON.parse(readFileSync(join(out, "plan.json"), "utf8"))
  assert.deepEqual(planned.jobs["package-tests"], { ids: [ui], rerun: [] })
  assert.match(readFileSync(outputs, "utf8"), /^mode=gate\n/m)
  assert.match(readFileSync(outputs, "utf8"), /^package-tests=1\n/m)
})
