import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { schemaErrors } from "./schema.mjs"
import { profiles, readTrace, runsInOf, shard, traceSeconds } from "./shard.mjs"

// The plan of a gated run (scripts/checks/README.md, Merge gate): which
// checks run, in which ci.yaml job and shard, and which stored pass each
// other selected check reuses. It runs in a job without dependencies, so it
// imports no package.

// A file that is absent or does not parse gives undefined.
const readJson = (path) => {
  try {
    return path && existsSync(path)
      ? JSON.parse(readFileSync(path, "utf8"))
      : undefined
  } catch {
    return undefined
  }
}

const readText = (path) =>
  existsSync(path) ? readFileSync(path, "utf8").trim().slice(0, 200) : ""

// True when the gated run accepts a stored pass of this class. A `pr` pass
// comes from a CI job of this PR. A `carry` hit is a pass of the PR head
// whose own class (`headSource`) this function accepts (withCarry).
export function accepted(source, config) {
  if (source === "ci" || source === "carry") return true
  if (source === "agent") return config.acceptAgentResults === true
  if (source === "pr") return config.acceptPrResults === true
  return false
}

// The selection with each check that `runs` gives selected, because the
// gate inputs changed (`reason.kind` is `jobs`, `gate`, `definition` or
// `runner`). Unless
// `keepHits`, each hit of such a check, also a `pr` hit, becomes a miss of
// this run with that mode: an earlier run of the PR can have run it with
// other gate inputs under the same key.
function withChecks(selection, runs, reason, { keepHits = false } = {}) {
  const added = selection.omitted
    .filter(runs)
    .map((check) => ({ ...check, reason }))
  // A `carry` hit is a pass of another key (the PR head), so `keepHits`
  // does not keep it.
  const taken = (selection.cache?.hits ?? []).filter(
    (hit) => runs(hit) && (!keepHits || hit.source === "carry"),
  )
  return {
    ...selection,
    selected: [...selection.selected, ...added],
    omitted: selection.omitted.filter((check) => !runs(check)),
    counts: {
      ...selection.counts,
      selected: selection.counts.selected + added.length,
    },
    cache: selection.cache && {
      ...selection.cache,
      hits: (selection.cache.hits ?? []).filter((hit) => !taken.includes(hit)),
      // A stored pass for the key of a check that runs: a failure
      // contradicts it (`rerun`). A taken `carry` hit gives a plain miss
      // with its head key (`headKey`).
      misses: [
        ...(selection.cache.misses ?? []),
        ...taken.map((hit) => ({
          id: hit.id,
          key: hit.key,
          ...(hit.source === "carry"
            ? { headKey: hit.headKey }
            : { mode: reason.kind }),
        })),
      ],
    },
  }
}

// The selection with each check of the jobs of a job-scoped ci.yaml change
// (decideMode): no cache key holds ci.yaml. A Storybook job runs on the
// Storybook build.
export function withJobChecks(selection, jobs) {
  return withChecks(selection, inJobs(jobs), { kind: "jobs", jobs })
}

// Tells if a check runs in one of these jobs of ci.yaml, or on their build.
export function inJobs(jobs) {
  const reached = new Set(
    jobs.flatMap((job) =>
      job === "storybook-build"
        ? ["storybook-required", "storybook-plays", "storybook-visual"]
        : [job],
    ),
  )
  return (check) =>
    reached.has(runsInOf(check.id)?.job) || reached.has(placeOf(check.id).job)
}

// The selection with each test of the CI scripts (`policy:tests-*`) of a
// change to a gate input that the base revision decides (`reason.kind`
// `gate`), to a runner file (`runner`) or to a definition of checks
// (`definition`, decideMode). These tests cover the gate code, the pin, the
// runner and the listing, so the LLM stage must not drop them.
// Their keys hold scripts/** and .github/**, so a hit is a pass of this
// code.
function withScriptTests(selection, reason) {
  return withChecks(
    selection,
    (check) => check.id.startsWith("policy:tests-"),
    reason,
    { keepHits: true },
  )
}

// The jobs of ci.yaml that run checks through the runner files in a gated
// run (selected.mjs, or run.mjs directly). A test keeps this set equal to the
// jobs of a pull_request run whose steps call one of them.
export const runnerJobs = new Set([
  "lint",
  "typecheck",
  "test-shards",
  "package-tests",
  "packages",
  "cargo",
  "storybook-plays",
  "storybook-visual",
  "upgrade-from-previous-release",
])

// The selection split into the accepted hit of each selected check and the
// ids of the checks that run.
function hitsAndRuns(selection, config) {
  const selected = new Set(selection.selected.map((check) => check.id))
  const hits = new Map()
  for (const hit of selection.cache?.hits ?? [])
    if (
      selected.has(hit.id) &&
      !hits.has(hit.id) &&
      accepted(hit.source, config)
    )
      hits.set(hit.id, hit)
  const ran = selection.selected
    .filter((check) => !hits.has(check.id))
    .map((check) => check.id)
  return { hits, ran }
}

// Orders check ids by their seconds in the trace. A check without a trace time
// comes last.
const fewestSeconds = (seconds) => {
  const cost = (id) => seconds.get(id) ?? Number.POSITIVE_INFINITY
  return (a, b) => cost(a) - cost(b) || (a < b ? -1 : 1)
}

// The floor of a change to a runner file (decideMode), which the LLM stage
// cannot drop. First every test of the CI scripts (withScriptTests). Then,
// after the hits, a canary in each runner job that runs no check: the check
// of that job with the fewest seconds in the trace. A canary gets no hit, so CI runs it with the runner of
// the PR. `stored` holds the hits of the deterministic selection with the
// PR store: the LLM stage drops the cache entry of each check that it
// drops, so a canary with a stored pass gets its miss with mode `runner`
// from there, and a failure is a contradiction. Returns the selection and
// the canary ids.
function withRunnerFloor(selection, { inputs, seconds, stored, config }) {
  let floored = withScriptTests(selection, { kind: "runner", inputs })
  const busy = new Set(
    hitsAndRuns(floored, config).ran.map((id) => placeOf(id).job),
  )
  const canaries = []
  for (const job of runnerJobs) {
    if (busy.has(job)) continue
    const [canary] = [...floored.selected, ...floored.omitted]
      .map((check) => check.id)
      .filter((id) => placeOf(id).job === job)
      .sort(fewestSeconds(seconds))
    if (!canary) continue
    canaries.push(canary)
    floored = withChecks(floored, (check) => check.id === canary, {
      kind: "runner",
      inputs,
      job,
    })
    const known = [
      ...(floored.cache?.hits ?? []),
      ...(floored.cache?.misses ?? []),
    ].some((item) => item.id === canary)
    const hit = stored.find((item) => item.id === canary)
    if (floored.cache && hit && !known)
      floored = {
        ...floored,
        cache: {
          ...floored.cache,
          misses: [
            ...(floored.cache.misses ?? []),
            { id: canary, key: hit.key, mode: "runner" },
          ],
        },
      }
  }
  return { selection: floored, canaries }
}

// The checks whose definition the PR changed. It compares two listings of
// the merge revision. The code of the PR made the manifest that the selector
// keyed. The code of the base revision made the other listing, before any PR
// code ran. It gives these lists of check ids:
// - `dropped`: the base lists the check, and the PR does not. Not a check
//   that moved (`movedTo`): the PR entry is in `changed`.
// - `twice`: a listing gives the id more than once. Then the plan cannot know
//   which entry the selector keyed.
// - `owned`: the `ownInputs` of the check differ, or only the PR gives the
//   check with `ownInputs`. Own inputs keep a change from selecting other
//   checks, so they can drop checks from the selection.
// - `changed`: a check with a key that only the PR lists, or whose entry
//   differs other than by more inputs or another intent, or that starts a
//   program of `builds` whose entry leaves something out (`narrowed`). More inputs only
//   make a key wider, so no pass of the old definition matches it. A
//   stochastic check has no key, so it reuses no pass.
// - `fresh`: the changed checks that may not reuse a stored pass. A pass of
//   another definition could have the key of such a check: the key does not
//   hold each changed definition (`definitions`), or the new entry leaves out
//   something that the old entry has (`narrower`, `narrowed`).
// It also gives `unproven`: the set of all checks whose key does not hold each
// changed definition, or holds the platform.
// `files` holds each changed file of the PR (`changed` in the selection), and
// `trace` the programs that each check started.
export function definitionChanges(
  base,
  manifest,
  { definitions, files, trace },
) {
  const keyed = (check) => !check.stochastic
  // The entry with its object keys in order, so that two entries with the
  // same fields compare equal.
  const rest = ({
    intent: _intent,
    inputs: _inputs,
    ownInputs: _own,
    ...item
  }) =>
    JSON.stringify(item, (_, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)),
          )
        : value,
    )
  const twice = [base, manifest].flatMap(({ checks }) =>
    checks
      .map((check) => check.id)
      .filter((id, index, ids) => ids.indexOf(id) !== index),
  )
  const covers = (some = [], all = []) =>
    some.every((item) => all.includes(item))
  const same = (a = [], b = []) => covers(a, b) && covers(b, a)
  const pr = new Map(manifest.checks.map((check) => [check.id, check]))
  const listed = new Map(base.checks.map((check) => [check.id, check]))
  const paths = new Set(files.map((file) => file.path))
  const added = new Set(
    files.filter((file) => file.kind === "added").map((file) => file.path),
  )
  // The PR entry of a Vitest file that the PR adds and lists in another lane:
  // the base code only puts a new file in its default lane. One check for one
  // check, so that no other check of the file is lost, and in a lane with a
  // job, because the gate runs no other check.
  const movedTo = (check) => {
    const entriesOf = ({ checks }) =>
      checks.filter((item) => item.file === check.file)
    const [other, ...others] = entriesOf(manifest)
    return check.family === "vitest" &&
      added.has(check.file) &&
      !check.ownInputs?.length &&
      entriesOf(base).length === 1 &&
      others.length === 0 &&
      other?.id === `vitest:${other?.lane}:${check.file}` &&
      keyed(other) &&
      runsInOf(other.id)
      ? other
      : undefined
  }
  const narrower = (old, check) =>
    !covers(old.inputs, check.inputs) ||
    !covers(old.programs, check.programs) ||
    !covers(old.env?.map(rest), check.env?.map(rest)) ||
    old.runtime !== check.runtime ||
    (check.portable === true && old.portable !== true) ||
    (old.cacheable === false && check.cacheable !== false)
  // The programs of `builds` whose PR entry is gone or leaves out an input or
  // `native`. The key of a check that starts a native program holds the
  // platform, and without `native` it does not.
  const narrowed = (base.builds ?? []).filter((old) => {
    const build = manifest.builds?.find((item) => item.output === old.output)
    return (
      !build ||
      !covers(old.inputs, build.inputs) ||
      (old.native === true && build.native !== true)
    )
  })
  const traced = new Map(trace?.checks?.map((item) => [item.id, item]))
  // True when the check starts one of these programs. The trace of main says
  // it, and so what the old key held. When the trace did not record it, or the
  // PR changed the test, the inputs decide: the lane of each check that can
  // start the program names its source.
  const starts = (check, programs) =>
    programs.some((build) => {
      const { recorded, cases } = traced.get(check.id) ?? {}
      return recorded?.includes("execs") && !paths.has(check.file)
        ? cases.some((item) => item.execs?.includes(build.output))
        : check.family === "vitest" && covers(build.inputs, check.inputs)
    })
  // The base entry of each check that both listings give, or that moved.
  const before = new Map()
  const dropped = []
  const owned = []
  const changed = []
  for (const check of base.checks) {
    const other = pr.get(check.id) ?? movedTo(check)
    if (other) before.set(other.id, check)
    if (!other) dropped.push(check.id)
    else if (other.id !== check.id) continue
    else if (!same(check.ownInputs, other.ownInputs)) owned.push(check.id)
    else if (
      keyed(check) &&
      (rest(check) !== rest(other) ||
        !covers(check.inputs, other.inputs) ||
        starts(check, narrowed))
    )
      changed.push(check.id)
  }
  for (const [id, check] of pr)
    if (listed.has(id)) continue
    else if (check.ownInputs?.length) owned.push(id)
    else if (keyed(check)) changed.push(id)
  // A key with the platform proves nothing here: the manifest job, which runs
  // code of the PR, writes the record that the platform comes from.
  const native = (manifest.builds ?? []).filter((build) => build.native)
  const unproven = new Set(
    manifest.checks
      .filter(
        (check) =>
          !check.portable ||
          starts(check, native) ||
          !definitions.every((path) => holds(check, path, paths)),
      )
      .map((check) => check.id),
  )
  return {
    dropped: dropped.sort(),
    twice: [...new Set(twice)].sort(),
    owned: owned.sort(),
    changed: changed.sort(),
    unproven,
    fresh: changed.filter(
      (id) =>
        unproven.has(id) ||
        (before.has(id) && narrower(before.get(id), pr.get(id))) ||
        starts(pr.get(id), narrowed),
    ),
  }
}

// The imports of the runner modules that the `inputs` of a check name: a key
// holds the import closure of each code input. Only the paths to a definition
// of checks count. A test keeps this table equal to the imports.
export const runnerImports = {
  "scripts/checks/run.mjs": [
    "scripts/checks/families.mjs",
    "scripts/checks/log.mjs",
    "scripts/checks/prerequisites.mjs",
    "scripts/checks/projects.mjs",
    "scripts/checks/trace.mjs",
  ],
  "scripts/checks/families.mjs": [
    "scripts/checks/builds.mjs",
    "scripts/checks/evals.mjs",
    "scripts/checks/lanes.mjs",
    "scripts/checks/prerequisites.mjs",
    "scripts/checks/projects.mjs",
    "scripts/checks/storybook.mjs",
  ],
  "scripts/checks/lanes.mjs": [
    "scripts/checks/log.mjs",
    "scripts/checks/prerequisites.mjs",
    "scripts/checks/trace.mjs",
  ],
  "scripts/checks/projects.mjs": [
    "scripts/checks/log.mjs",
    "scripts/checks/ui-bundled-imports.mjs",
    "scripts/ci/check-pins.mjs",
    "scripts/ci/deploy-images.mjs",
  ],
  "scripts/checks/storybook.mjs": [
    "apps/ui/.storybook/check-modules.mjs",
    "scripts/checks/log.mjs",
    "scripts/checks/prerequisites.mjs",
    "scripts/checks/trace-lines.mjs",
    "scripts/checks/visual.mjs",
    "scripts/ci/storybook-play.mjs",
  ],
  "scripts/checks/visual.mjs": ["scripts/checks/log.mjs"],
}

// True when the key of `check` holds the definition of checks at `path`: an
// input names it, or an input imports it. A module that the PR changes
// (`changed`) proves no import, because the PR can have removed it.
const holds = (check, path, changed) =>
  names(check, path) ||
  check.inputs.some((input) => imports(input, path, changed))

// True when an input of `check` is the file at `path` or a folder above it.
const names = (check, path) =>
  check.inputs.some(
    (input) =>
      input === path ||
      (input.endsWith("/**") && path.startsWith(input.slice(0, -2))),
  )

// True when a runner module imports `path`, directly or not, and not through
// a module of `changed`.
const imports = (file, path, changed = new Set()) =>
  !changed.has(file) &&
  (runnerImports[file] ?? []).some(
    (next) => next === path || imports(next, path, changed),
  )

// The module that lists and runs the checks of a family. The project families
// (types, lint, policy, builds and Rust) share one. A test keeps this equal to
// `runners` in families.mjs.
export const moduleOf = (family) =>
  ({
    vitest: "scripts/checks/lanes.mjs",
    storybook: "scripts/checks/storybook.mjs",
    eval: "scripts/checks/evals.mjs",
  })[family] ?? "scripts/checks/projects.mjs"

// True when a change to the definition at `path` can change how `check` runs:
// the module of its family is that file or imports it, or its lane names it. A
// project check reads the folders of its inputs only as source.
const runsWith = (check, path) =>
  moduleOf(check.family) === path ||
  imports(moduleOf(check.family), path) ||
  (moduleOf(check.family) === moduleOf("lint")
    ? check.inputs.includes(path)
    : names(check, path))

// The floor of a change to a definition of checks, which the LLM stage cannot
// drop: each test of the CI scripts, each check whose definition the PR
// changed, and one check in each job that runs checks of a changed family.
// The floor adds nothing to a job with a selected check whose key proves the
// change. Else it takes one check (`changes.kept`): a selected one, else one
// with a stored pass that proves the change, else the one with the fewest
// seconds. A pass that does not prove the change does not count for it.
// Returns the function that adds the floor to a selection.
function withDefinitionFloor({
  manifest,
  definitions,
  changes,
  stored,
  seconds,
}) {
  const { changed, unproven } = changes
  const reason = { kind: "definition", inputs: definitions }
  const proven = new Set(
    stored.map((hit) => hit.id).filter((id) => !unproven.has(id)),
  )
  const jobs = new Map()
  for (const check of manifest.checks) {
    const { job } = placeOf(check.id)
    if (job && definitions.some((path) => runsWith(check, path)))
      jobs.set(job, [...(jobs.get(job) ?? []), check.id])
  }
  const order = fewestSeconds(seconds)
  for (const ids of jobs.values())
    ids.sort((a, b) => proven.has(b) - proven.has(a) || order(a, b))
  return (selection) => {
    changes.kept = []
    let floored = withChecks(
      withScriptTests(selection, reason),
      (check) => changed.includes(check.id),
      reason,
      { keepHits: true },
    )
    const omitted = new Set(floored.omitted.map((check) => check.id))
    const selected = new Set(floored.selected.map((check) => check.id))
    for (const [job, ids] of jobs) {
      const present = ids.filter((id) => selected.has(id))
      if (present.some((id) => !unproven.has(id))) continue
      const one = present[0] ?? ids.find((id) => omitted.has(id))
      if (!one) continue
      changes.kept.push(one)
      floored = withChecks(
        floored,
        (check) => check.id === one,
        { ...reason, job },
        { keepHits: true },
      )
    }
    return floored
  }
}

// The selection of the gate: the selected and omitted checks of the LLM job
// (the deterministic layers, then the LLM stage), with the cache lookup of
// the select job. A check that only the LLM job selected (the LLM added it,
// or the package intent step widened to it) has the lookup of the LLM job
// (`added`), and without a valid one it runs: `addedCause` says why.
// A failed LLM job, an invalid LLM record, or a record whose model steps did
// not decide (stageCause) keeps the selection of the select job, with a note
// that says why, so that its checks run. The selection then also holds
// `llmFailure`, and the gate fails with it (ADR-064; the CTO, 2026-12-12:
// "Not having the model key is a failure"). Only a failed select job or plan
// job gives a full run. `floor` adds the checks that the LLM stage cannot
// drop, before the lookups join, so that each one keeps its lookup.
export function combine(
  select,
  record,
  llmCause,
  { added, addedCause, floor = (selection) => selection } = {},
) {
  const cause = !record
    ? llmCause || "no valid selection record"
    : schemaErrors(record, "selection.v1", 1).length
      ? "no valid selection record"
      : stageCause(record)
  if (cause)
    return {
      ...floor(select),
      notes: [
        ...select.notes,
        `llm job: ${cause}; the deterministic selection stays`,
      ],
      llmFailure: cause,
    }
  const llm = floor(record)
  const chosen = new Set(llm.selected.map((check) => check.id))
  const selected = new Set(select.selected.map((check) => check.id))
  const valid = added?.cache && !schemaErrors(added, "selection.v1", 1).length
  const lookup = valid ? added.cache : {}
  // The lookup of the select job for each check that it selected; the lookup
  // of the LLM job only for the other ones.
  const joined = (list) => [
    ...(select.cache[list] ?? []).filter(({ id }) => chosen.has(id)),
    ...(lookup[list] ?? []).filter(
      ({ id }) => chosen.has(id) && !selected.has(id),
    ),
  ]
  const noLookup =
    added && !valid
      ? "no valid lookup of the added checks"
      : valid && !lookup.shared
        ? "the shared store did not answer the lookup of the added checks"
        : addedCause
  return {
    ...llm,
    timingsMs: select.timingsMs,
    ...(noLookup && {
      notes: [
        ...llm.notes,
        `llm job: ${noLookup}; the checks that only the LLM stage selected run`,
      ],
    }),
    cache: select.cache && {
      ...select.cache,
      hits: joined("hits"),
      misses: joined("misses"),
      unkeyed: joined("unkeyed"),
      // withCarry carries no pass to a quarantined key. A lookup that names
      // none did not read the quarantine, so each of its misses counts.
      ...(select.cache.quarantined && {
        quarantined: [
          ...select.cache.quarantined,
          ...(lookup.quarantined ??
            (lookup.misses ?? []).map((miss) => miss.key)),
        ],
      }),
    },
  }
}

// A miss whose key has a stored pass that this run does not accept: a check
// of a job-scoped ci.yaml change (withJobChecks), a check whose definition
// the PR changed (`fresh`, definitionChanges), a canary of a runner change
// (withRunnerFloor) or a quarantined key (withStoreHits).
export const storedMiss = (miss) =>
  ["jobs", "definition", "runner", "quarantined"].includes(miss.mode)

// The PR store: the passes of the earlier runs of this PR (the `pr` class).
// The merge gate job writes it to the GitHub Actions cache of the PR, and the
// plan job reads it. Only the runs of this PR can write that cache scope.
export function readStore(value) {
  const empty = { schemaVersion: 1, entries: [], quarantined: [] }
  if (value?.schemaVersion !== 1) return empty
  const hex = (text) => typeof text === "string" && /^[0-9a-f]{64}$/.test(text)
  return {
    schemaVersion: 1,
    entries: (Array.isArray(value.entries) ? value.entries : []).filter(
      (entry) =>
        typeof entry?.id === "string" &&
        hex(entry.key) &&
        /^\d+$/.test(String(entry.run)) &&
        typeof entry.createdAt === "string" &&
        !Number.isNaN(Date.parse(entry.createdAt)),
    ),
    quarantined: (Array.isArray(value.quarantined)
      ? value.quarantined
      : []
    ).filter(hex),
  }
}

// The selection with a `pr` hit for each miss whose id and key have a pass in
// the PR store. A key that the PR store quarantined has no hit of any class
// in this PR: the check runs.
export function withStoreHits(selection, store) {
  if (!selection.cache) return selection
  const blocked = new Set(store.quarantined)
  const refused = (selection.cache.hits ?? []).filter((hit) =>
    blocked.has(hit.key),
  )
  const passes = new Map(
    store.entries
      .filter((entry) => !blocked.has(entry.key))
      .map((entry) => [`${entry.id}\0${entry.key}`, entry]),
  )
  const hits = (selection.cache.hits ?? []).filter(
    (hit) => !blocked.has(hit.key),
  )
  const misses = refused.map((hit) => ({
    id: hit.id,
    key: hit.key,
    mode: "quarantined",
  }))
  for (const miss of selection.cache.misses ?? []) {
    const entry = passes.get(`${miss.id}\0${miss.key}`)
    if (entry)
      hits.push({
        id: miss.id,
        key: miss.key,
        source: "pr",
        provenance: {
          hostKind: "ci",
          createdAt: entry.createdAt,
          run: String(entry.run),
        },
      })
    else misses.push(miss)
  }
  return {
    ...selection,
    cache: {
      ...selection.cache,
      hits,
      misses,
      notes: [
        ...(selection.cache.notes ?? []),
        ...refused.map(
          (hit) =>
            `${hit.id}: a gated run of this PR failed its key after a stored pass, so the ${hit.source} hit is not accepted`,
        ),
      ],
    },
  }
}

// Main-delta carry (scripts/checks/README.md, Main-delta carry): a pass of
// the PR head counts at the merge revision when the changes that main
// brought since the merge base do not select its check. `lookup` is the
// cache lookup of the select job on the tree of the PR head (the second
// parent of the merge revision), with the same rules and toolchain record;
// `lookupCause` says why it is missing. `delta` is the selection of the LLM
// job on main's delta: the merge revision against the PR head, with the LLM
// stage. A miss of the merge revision becomes a `carry` hit when:
// - the head key of its check has a pass of a class that the gate accepts,
//   also in the PR store, and neither key is quarantined;
// - main's delta omits the check;
// - the check is not a `selectBy` check with `ownInputs` in `manifest` (the
//   listing of the PR). Only its own inputs select such a check, so main's
//   delta omits it also when main changed an input of its key (the release
//   test on AWS: main changed the code that the canary deploys).
// Without a valid delta whose model steps answered, no pass carries, and the
// checks run. Returns the selection and the carry record of the plan (the
// head, or why no pass carries), or no record when the select job made no
// lookup (main did not move, or the merge revision has no miss).
export function withCarry(
  selection,
  { lookup, lookupCause, delta, deltaCause, store, config, manifest },
) {
  if (!lookup && !lookupCause) return { selection }
  if (!lookup) return { selection, carry: { cause: lookupCause } }
  if (schemaErrors(lookup, "selection.v1", 1).length || !lookup.cache)
    return { selection, carry: { cause: "no valid lookup of the PR head" } }
  // Each pass of the PR head, of any class. A check with one that runs
  // keeps its head key (`headKey`): its failure quarantines that pass in
  // the PR store (nextStore in gate.mjs), also when no pass carried here.
  const passes = new Map(
    withStoreHits(lookup, store).cache.hits.map((hit) => [hit.id, hit]),
  )
  const cause = carryCause(selection, lookup, delta, deltaCause)
  const blocked = new Set([
    ...store.quarantined,
    ...(selection.cache.quarantined ?? []),
    ...(lookup.cache.quarantined ?? []),
  ])
  // The checks that a valid selection of main's delta omits.
  const reached = new Set(cause ? [] : delta.selected.map((check) => check.id))
  const omitted = new Set(
    (cause ? [] : delta.omitted)
      .map((check) => check.id)
      .filter((id) => !reached.has(id)),
  )
  const keyOnly = new Set(
    (manifest?.checks ?? [])
      .filter((check) => check.selectBy && check.ownInputs?.length)
      .map((check) => check.id),
  )
  const hits = [...(selection.cache.hits ?? [])]
  const misses = []
  for (const miss of selection.cache.misses ?? []) {
    const pass = passes.get(miss.id)
    if (
      !cause &&
      pass &&
      !keyOnly.has(miss.id) &&
      accepted(pass.source, config) &&
      omitted.has(miss.id) &&
      !blocked.has(miss.key) &&
      !blocked.has(pass.key)
    )
      hits.push({
        id: miss.id,
        key: miss.key,
        source: "carry",
        headSource: pass.source,
        headKey: pass.key,
        provenance: pass.provenance,
      })
    else misses.push(pass ? { ...miss, headKey: pass.key } : miss)
  }
  return {
    selection: { ...selection, cache: { ...selection.cache, hits, misses } },
    carry: cause ? { cause } : { head: delta.base },
  }
}

// Why no pass of the PR head carries, or undefined: each cache lookup must
// name its quarantined keys, and main's delta needs a valid selection whose
// model steps answered.
function carryCause(selection, lookup, delta, deltaCause) {
  if (
    [selection, lookup].some(
      (record) => !Array.isArray(record.cache?.quarantined),
    )
  )
    return "a cache lookup names no quarantined key"
  if (!delta) return deltaCause || "no selection of main's delta"
  if (schemaErrors(delta, "selection.v1", 1).length)
    return "no valid selection of main's delta"
  return stageCause(delta, " on main's delta")
}

// Why the model steps of a selection record did not decide: the LLM stage did
// not run or fell back, or the package intent step fell back on some groups.
// Undefined when they decided.
function stageCause(record, on = "") {
  if (!record.llm) return `the LLM stage did not run${on}`
  if (record.llm.fallback) return `LLM fallback${on} (${record.llm.fallback})`
  if (record.packageIntent?.fallback && record.packageIntent.groups > 0)
    return `package intent fallback${on} (${record.packageIntent.fallback})`
  return undefined
}

// Where a check runs in a gated run. Every Storybook play runs in the
// Storybook plays shards, and each screenshot in the screenshots shards
// (runsIn). A check that no job of ci.yaml runs has no job.
export function placeOf(id) {
  const [family, lane] = id.split(":")
  if (family === "storybook" && lane !== "visual")
    return { job: "storybook-plays" }
  const job = runsInOf(id)?.job
  return job ? { job } : {}
}

// The image builds of the Production build job. A test keeps these entries
// equal to the matrix of ci.yaml.
const imageOptions = {
  "chat-sandbox": { context: "scripts/chat-sandbox" },
  "cost-telemetry": { context: "ops/observability/cost-telemetry" },
}

// The matrix jobs whose checks shard.mjs packs into shards.
const shardedJobs = ["test-shards", "storybook-plays", "storybook-visual"]

// The jobs that a gated run starts, with the checks of each (`jobs` in
// plan.json). Each job has the ids that it runs and the ids that it runs once
// more when they fail (`rerun`: a stored pass has the key of the check, so a
// failure is a contradiction). A matrix job has a list of entries.
export function jobPlans(ran, seconds, rerun = new Set()) {
  const part = (ids) => ({
    ids,
    rerun: ids.filter((id) => rerun.has(id)),
  })
  const byJob = new Map()
  for (const id of ran) {
    const { job } = placeOf(id)
    if (!job) continue
    byJob.set(job, [...(byJob.get(job) ?? []), id])
  }
  const jobs = {}
  for (const [job, ids] of byJob) {
    ids.sort()
    if (shardedJobs.includes(job)) {
      const shards = Object.values(shard(ids, seconds)).flat()
      jobs[job] = shards.map((item, index) => ({
        lane: "selected",
        shard: index + 1,
        count: shards.length,
        plan: part(item.ids),
      }))
    } else if (job === "production-builds")
      jobs[job] = ids.map((id) => {
        const [, lane, ...file] = id.split(":")
        const name = lane.replace(/^image-/, "")
        return { name, dockerfile: file.join(":"), ...imageOptions[name] }
      })
    else jobs[job] = part(ids)
  }
  return jobs
}

// The outputs of the plan job: only what GitHub needs to start each job. A
// job without an output does not start. A matrix job gets its entries
// without their check ids; another job gets the count of its checks. Each
// job reads its check ids from plan.json (selected.mjs). The `needs` context
// of the Merge gate job holds these outputs in one environment value, and
// Linux limits that value to 128 KiB, so they must not grow with the count
// of checks.
function jobOutputs(jobs) {
  const outputs = {}
  for (const [job, value] of Object.entries(jobs))
    outputs[job] = Array.isArray(value)
      ? JSON.stringify(value.map(({ plan: _plan, ...entry }) => entry))
      : String(value.ids.length)
  if (jobs["storybook-plays"] || jobs["storybook-visual"])
    outputs["storybook-build"] = "true"
  return outputs
}

// The plan of a nightly run on main (scripts/checks/README.md, Traces), from
// the record of `factory nightly plan`: its `run` ids in the jobs of ci.yaml.
// A full factory plan (by hand, without a previous trace, or each 7 days)
// gives a full run. An incremental one gives a gated run with three
// differences from a PR run:
// - The project checks (typecheck, lint, policy) run in the Project check
//   times job, which records their time for the trace.
// - The Storybook plays job renders each story whose play check runs, or whose
//   screenshot check needs a new trace record: one rendered story records the
//   lines of both ids (storybook-plays.mjs, STORYBOOK_IDS). A screenshot
//   check of the run (in the trace or in the audit sample) also runs in the
//   screenshots job.
// - No check is in `rerun`: each job of the nightly run runs its failed checks
//   once more for the Results writer.
// `seconds` are the check times of the previous trace (traceSeconds).
export function nightlyPlan(factory, seconds) {
  if (factory?.schemaVersion !== 1 || !Array.isArray(factory.run))
    throw new Error("not a factory nightly plan (schemaVersion 1)")
  if (factory.full)
    return {
      schemaVersion: 1,
      config: "nightly",
      mode: "full",
      reason: `nightly: ${factory.full}`,
      jobs: {},
      outputs: {},
    }
  const family = (id) => id.split(":")[0]
  const project = (id) => ["typecheck", "lint", "policy"].includes(family(id))
  const traced = new Set(factory.trace.map((planned) => planned.id))
  const visual = (id) => id.startsWith("storybook:visual:")
  const playsOf = (id) =>
    visual(id) ? `storybook:plays:${id.slice("storybook:visual:".length)}` : id
  // One id for each story (`<file>#<story>`): a render records every check id
  // of its story in the trace of its shard, and `trace.mjs merge` rejects an
  // id in two traces. The id of the play or required check wins.
  const byStory = new Map()
  for (const id of factory.run)
    if (family(id) === "storybook" && (!visual(id) || traced.has(id))) {
      const story = id.split(":").slice(2).join(":")
      if (!visual(id) || !byStory.has(story)) byStory.set(story, playsOf(id))
    }
  const rendered = [...byStory.values()].sort()
  const rest = factory.run.filter(
    (id) => !project(id) && (family(id) !== "storybook" || visual(id)),
  )
  const jobs = jobPlans(rest, seconds)
  if (rendered.length) {
    const shards = Object.values(shard(rendered, seconds)).flat()
    jobs["storybook-plays"] = shards.map((item, index) => ({
      lane: "selected",
      shard: index + 1,
      count: shards.length,
      plan: { ids: item.ids, rerun: [] },
    }))
  }
  const projects = factory.run.filter(project).sort()
  if (projects.length) jobs["project-checks"] = { ids: projects, rerun: [] }
  return {
    schemaVersion: 1,
    config: "nightly",
    mode: "gate",
    reason: "nightly",
    ran: factory.run,
    rerun: [],
    jobs,
    outputs: jobOutputs(jobs),
  }
}

// The shards of each sharded job of a gated run, for the merge gate report:
// the shard count, the shard count of a full run, and the estimated minutes
// of tests in all shards and in the longest shard.
function packing(ran, seconds) {
  const out = {}
  for (const job of shardedJobs) {
    const ids = ran.filter((id) => placeOf(id).job === job)
    for (const [profile, list] of Object.entries(shard(ids, seconds))) {
      const minutes = (value) => Math.round((value / 60) * 10) / 10
      out[job] = {
        shards: list.length,
        fullShards: profiles[profile].maxShards,
        minutes: minutes(list.reduce((sum, item) => sum + item.seconds, 0)),
        longestMinutes: minutes(Math.max(...list.map((item) => item.seconds))),
      }
    }
  }
  return out
}

// Why the selector gave no selection for this run, or undefined when it did.
// <inputs> holds the artifacts of the manifest and select jobs.
export function fallbackOf({ mode, selection, inputs, needs }) {
  const select = needs["merge-gate-select"]?.result
  if (!mode)
    return `manifest job ${needs["merge-gate-manifest"]?.result ?? "did not run"}`
  if (mode.mode !== "select") return mode.reason
  if (select !== "success" || !selection) {
    // The select job writes why it failed: the download, the hash, the exit
    // code of the selector, or a timeout.
    const cause = readText(join(inputs, "select-cause.txt"))
    return `selector unavailable: ${cause || `select job ${select ?? "did not run"}`}`
  }
  const errors = schemaErrors(selection, "selection.v1", 1)
  if (errors.length)
    return `selector unavailable: the record does not match the schema (${errors[0]})`
  return undefined
}

// The plan of this PR run. `mode` is `gate` only when merge-gate.json is in
// gate mode and the selector gave a selection; else the run is full.
export function plan({ config, inputs, needs, store }) {
  const mode = readJson(join(inputs, "mode.json"))
  const select = readJson(join(inputs, "selection.json"))
  const fallback = fallbackOf({ mode, selection: select, inputs, needs })
  const gate = config.mode === "gate"
  const full = (reason) => ({
    schemaVersion: 1,
    config: config.mode,
    mode: "full",
    reason,
    jobs: {},
    outputs: {},
  })
  if (fallback) return full(fallback)
  const trace = existsSync(join(inputs, "trace.json.gz"))
    ? readTrace(join(inputs, "trace.json.gz"))
    : undefined
  const seconds = traceSeconds(trace)
  // A change to a definition of checks (decideMode): the code of the base
  // revision listed the same tree, and the plan compares that listing with
  // the manifest of the PR.
  const definitions = mode.definitions ?? []
  let changes
  if (definitions.length) {
    const fullFor = (reason) =>
      full(`definitions of checks changed, and ${reason}`)
    const base = readJson(join(inputs, "base-manifest.json"))
    const manifest = readJson(join(inputs, "manifest.json"))
    if (
      [base, manifest].some(
        (listing) => !listing || schemaErrors(listing, "manifest.v1", 1).length,
      )
    )
      return fullFor(
        "no valid listing of the base revision or of the PR is available",
      )
    if (!select.changed)
      return fullFor("the selection does not name the changed files")
    changes = definitionChanges(base, manifest, {
      definitions,
      files: select.changed,
      trace,
    })
    const { dropped, twice, owned } = changes
    if (twice.length)
      return fullFor(
        `a listing gives a check id twice: ${twice.slice(0, 3).join(", ")}`,
      )
    if (owned.length)
      return fullFor(
        `the own inputs of a check changed: ${owned.slice(0, 3).join(", ")}${owned.length > 3 ? " and more" : ""}`,
      )
    if (dropped.length)
      return fullFor(
        `the listing of this PR drops ${dropped.length} ${dropped.length === 1 ? "check" : "checks"} that the base revision lists for the same tree: ${dropped.slice(0, 3).join(", ")}${dropped.length > 3 ? " and more" : ""}`,
      )
  }
  const passes = withStoreHits(select, store).cache?.hits ?? []
  let selection = combine(
    select,
    readJson(join(inputs, "llm-selection.json")),
    readText(join(inputs, "llm-cause.txt")),
    {
      added: readJson(join(inputs, "added-lookup.json")),
      addedCause: readText(join(inputs, "added-lookup-cause.txt")),
      ...(changes && {
        floor: withDefinitionFloor({
          manifest: readJson(join(inputs, "manifest.json")),
          definitions,
          changes,
          stored: passes.filter((hit) => accepted(hit.source, config)),
          seconds,
        }),
      }),
    },
  )
  // The PR store first: a check of a job-scoped ci.yaml change then loses
  // its `pr` hit too. Then the carry: a later rule that runs a check takes
  // its carry hit back too.
  selection = withStoreHits(selection, store)
  let carry
  ;({ selection, carry } = withCarry(selection, {
    lookup: readJson(join(inputs, "head-lookup.json")),
    lookupCause: readText(join(inputs, "head-lookup-cause.txt")),
    delta: readJson(join(inputs, "main-delta.json")),
    deltaCause: readText(join(inputs, "main-delta-cause.txt")),
    store,
    config,
    manifest: readJson(join(inputs, "manifest.json")),
  }))
  if (mode.jobs?.length) selection = withJobChecks(selection, mode.jobs)
  if (changes) {
    const fresh = new Set([
      ...changes.fresh,
      ...changes.kept.filter((id) => changes.unproven.has(id)),
    ])
    selection = withChecks(selection, (check) => fresh.has(check.id), {
      kind: "definition",
      inputs: definitions,
    })
    // The selector lists a stochastic check in no list, so a check that the
    // PR made stochastic is in no selection: the plan cannot run it.
    const selected = new Set(selection.selected.map((check) => check.id))
    const lost = changes.changed.filter((id) => !selected.has(id))
    if (lost.length)
      return full(
        `definitions of checks changed, and ${lost.length} ${lost.length === 1 ? "check" : "checks"} whose definition changed ${lost.length === 1 ? "is" : "are"} in no selection: ${lost.slice(0, 3).join(", ")}`,
      )
  }
  const gateInputs = mode.gateInputs ?? []
  if (gateInputs.length)
    selection = withScriptTests(selection, { kind: "gate", inputs: gateInputs })
  const runner = mode.runner ?? []
  let canaries = []
  if (runner.length)
    ({ selection, canaries } = withRunnerFloor(selection, {
      inputs: runner,
      seconds,
      stored: passes,
      config,
    }))
  const { hits, ran } = hitsAndRuns(selection, config)
  // A check that runs although a pass is stored for its key: a hit that is
  // not accepted, a check of a job-scoped ci.yaml change, a canary of a
  // runner change, or a quarantined key.
  const stored = new Set([
    ...(selection.cache?.hits ?? []).map((hit) => hit.id),
    ...(selection.cache?.misses ?? [])
      .filter(storedMiss)
      .map((miss) => miss.id),
  ])
  const rerun = new Set(ran.filter((id) => stored.has(id)))
  const jobs = gate ? jobPlans(ran, seconds, rerun) : {}
  return {
    schemaVersion: 1,
    config: config.mode,
    mode: gate ? "gate" : "full",
    reason: `${gate ? "gate" : config.mode}${
      gateInputs.length
        ? `; gate inputs changed (${gateInputs.join(", ")}): the gate code and the pin of the base revision decide, and every test of the CI scripts runs`
        : ""
    }${
      runner.length
        ? `; runner changed (${runner.join(", ")}): every test of the CI scripts runs, and each job that runs checks through the runner runs a check with no stored pass`
        : ""
    }${
      changes
        ? `; definitions of checks changed (${definitions.join(", ")}): the base revision listed the same tree, and the definition of ${changes.changed.length} checks changed, of which ${changes.fresh.length} may not reuse a stored pass`
        : ""
    }`,
    gateInputs,
    // The jobs whose steps in ci.yaml the PR changed.
    ...(mode.jobs?.length && { changedJobs: mode.jobs }),
    // The carried hits that the later rules kept.
    ...(carry && {
      carry: {
        ...carry,
        ids: [...hits.values()]
          .filter((hit) => hit.source === "carry")
          .map((hit) => hit.id),
      },
    }),
    ...(runner.length && { runner: { inputs: runner, canaries } }),
    ...(changes && {
      definitions: {
        inputs: definitions,
        changed: changes.changed,
        fresh: changes.fresh,
        kept: changes.kept,
      },
    }),
    selection,
    hits: [...hits.values()],
    ran,
    rerun: [...rerun].sort(),
    jobs,
    outputs: jobOutputs(jobs),
    shards: gate ? packing(ran, seconds) : {},
  }
}
