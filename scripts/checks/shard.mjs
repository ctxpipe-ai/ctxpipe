import { readFileSync } from "node:fs"
import { gunzipSync } from "node:zlib"

// Packs check ids into the shards of the CI jobs that run them (the profile
// jobs of the merge gate, scripts/checks/README.md). The selector outputs
// only ids; this public module decides how they run.

// Each profile is one CI job with one setup. `setupMinutes` is the time of a
// shard before its tests start, measured on CI run 40322361899.
// `maxShards` is the shard count of the job in today's full run.
export const profiles = {
  project: { setupMinutes: 0.4, maxShards: 2 },
  node: { setupMinutes: 0.3, maxShards: 1 },
  // The database shards run on GitHub-hosted runners (ADR-065): 84 to 100
  // seconds before the tests start on CI run 44989551535.
  database: { setupMinutes: 1.5, maxShards: 10 },
  upgrade: { setupMinutes: 1.1, maxShards: 1 },
  codesearch: { setupMinutes: 0.3, maxShards: 1 },
  storybook: { setupMinutes: 0.6, maxShards: 5 },
  // The screenshots job: checkout, install, the Storybook build and the pull
  // of the pinned Playwright image, from the job start to the first capture
  // (43 seconds on CI run 42552424967; 22 to 39 seconds to the capture step
  // in 3 more runs, on Blacksmith). On a GitHub-hosted runner the job got
  // to the capture step in 39 to 43 seconds (CI run 44989551535). Its one
  // job captured about 900 stories in 30 minutes, so a full run has 4 shards.
  visual: { setupMinutes: 0.8, maxShards: 4 },
}

// A Storybook or screenshots shard needs the Storybook build job first.
export const storybookBuildMinutes = 1.2

// Where each check runs, by `<family>:<lane>` or else `<family>`: `job` is
// the job of the full run, `profile` the setup that the shards of a gated run
// share (plan.mjs puts each check in its job).
// A check without an entry (the latency check) runs in no job of PR CI.
// A build check has no profile: its job is a plain build, one matrix entry
// for each image, or one runner step for each package.
const runsIn = {
  lint: { job: "lint", profile: "project" },
  policy: { job: "lint", profile: "project" },
  typecheck: { job: "typecheck", profile: "project" },
  cargo: { job: "cargo" },
  "storybook:required": { job: "storybook-required", profile: "storybook" },
  "storybook:visual": { job: "storybook-visual", profile: "visual" },
  storybook: { job: "storybook-plays", profile: "storybook" },
  "vitest:backend": { job: "test-shards", profile: "database" },
  "vitest:contracts": { job: "test-shards", profile: "database" },
  "vitest:ui": { job: "package-tests", profile: "node" },
  "vitest:cli": { job: "package-tests", profile: "node" },
  "vitest:aws-cdk": { job: "package-tests", profile: "node" },
  "vitest:visual-review": { job: "package-tests", profile: "node" },
  "vitest:orgbench": { job: "package-tests", profile: "node" },
  "vitest:upgrade": {
    job: "upgrade-from-previous-release",
    profile: "upgrade",
  },
  "vitest:codesearch": { job: "codesearch", profile: "codesearch" },
  "vitest:codesearch-bun": { job: "codesearch", profile: "codesearch" },
  ...Object.fromEntries([
    ...[
      "backend",
      "worker",
      "ui",
      "codesearch",
      "docs",
      "chat-sandbox",
      "cost-telemetry",
    ].map(
      (name) => [`build:image-${name}`, { job: "production-builds" }],
    ),
    ...["backend", "codesearch", "aws-cdk", "cli"].map((name) => [
      `build:package-${name}`,
      { job: "packages" },
    ]),
  ]),
}

// The jobs of today's full run that run a check.
export const checkJobs = new Set(Object.values(runsIn).map((run) => run.job))

// The job and the profile of a check id, or undefined.
export function runsInOf(id) {
  const [family, lane] = id.split(":")
  return runsIn[`${family}:${lane}`] ?? runsIn[family]
}

// The seconds of each check of a trace: the sum of its case times, or its
// entry in `durations` (a check that ran without a trace record).
export function traceSeconds(trace) {
  const seconds = new Map()
  for (const check of trace?.checks ?? [])
    seconds.set(
      check.id,
      check.cases.reduce((sum, item) => sum + item.durationMs, 0) / 1000,
    )
  for (const [id, ms] of Object.entries(trace?.durations ?? {}))
    seconds.set(id, ms / 1000)
  return seconds
}

export function readTrace(path) {
  return JSON.parse(gunzipSync(readFileSync(path)).toString("utf8"))
}

const weights = () =>
  JSON.parse(
    readFileSync(new URL("../ci/test-weights.json", import.meta.url), "utf8"),
  )

// The median seconds of the traced checks of each `<family>:<lane>`, for
// each map of trace seconds.
const lanesMedians = new WeakMap()
function laneMedian(seconds, lane) {
  if (!lanesMedians.has(seconds)) {
    const byLane = new Map()
    for (const [id, value] of seconds) {
      const key = id.split(":").slice(0, 2).join(":")
      byLane.set(key, [...(byLane.get(key) ?? []), value])
    }
    const medians = new Map()
    for (const [key, values] of byLane) {
      values.sort((a, b) => a - b)
      const middle = values.length >> 1
      medians.set(
        key,
        values.length % 2
          ? values[middle]
          : (values[middle - 1] + values[middle]) / 2,
      )
    }
    lanesMedians.set(seconds, medians)
  }
  return lanesMedians.get(seconds).get(lane)
}

// The estimated seconds of one check: the trace, then the measured file
// weights of CI (scripts/ci/test-weights.json), then the median of the
// traced checks of its lane, then a fixed guess.
export function estimate(id, seconds, fileWeights = weights()) {
  const [family, lane, ...rest] = id.split(":")
  // The trace holds the lines of a screenshot check from the plays run
  // (storybook-plays.mjs), so its time is the play time, not the capture
  // time in the container. A full run captured about 900 stories in 30
  // minutes: 2 seconds each.
  if (family === "storybook" && lane === "visual") return 2
  if (seconds.has(id)) return seconds.get(id)
  const file = rest.join(":")
  const directory = { backend: "apps/backend/", contracts: "apps/backend/" }
  const weight = fileWeights[lane]?.[file.replace(directory[lane] ?? "", "")]
  if (weight !== undefined) return weight
  const median = laneMedian(seconds, `${family}:${lane}`)
  if (median !== undefined) return median
  return family === "typecheck" ? 60 : family === "storybook" ? 3 : 10
}

// The test seconds that one shard of a gated run holds before the run adds
// a shard. Each shard pays its setup again (runner, checkout, install,
// services: 0.3 to 1.4 minutes, `profiles`), and runner minutes cost money.
// A higher target gives fewer shards and fewer runner minutes, but a longer
// wall time. A full run keeps the shard counts of ci.yaml.
export const shardTargetSeconds = 600

// The checks, longest first, in `count` shards: each check goes to the shard
// with the least time.
function pack(checks, count) {
  const shards = Array.from({ length: count }, () => ({ ids: [], seconds: 0 }))
  for (const check of checks) {
    const least = shards.reduce((low, item) =>
      item.seconds < low.seconds ? item : low,
    )
    least.ids.push(check.id)
    least.seconds += check.seconds
  }
  return shards
}

// The shards of each profile: the fewest shards that hold at most
// `shardTargetSeconds` of tests each, at least 1 and at most `maxShards`.
// The longest check goes first, each to the shard with the least time.
export function shard(ids, seconds, fileWeights = weights()) {
  const byProfile = new Map()
  for (const id of new Set(ids)) {
    const profile = runsInOf(id)?.profile
    if (!profile) continue
    byProfile.set(profile, [
      ...(byProfile.get(profile) ?? []),
      { id, seconds: estimate(id, seconds, fileWeights) },
    ])
  }
  const out = {}
  for (const [profile, checks] of [...byProfile].sort(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    checks.sort((a, b) => b.seconds - a.seconds || (a.id < b.id ? -1 : 1))
    const total = checks.reduce((sum, check) => sum + check.seconds, 0)
    const most = Math.min(profiles[profile].maxShards, checks.length)
    let count = Math.min(
      most,
      Math.max(1, Math.ceil(total / shardTargetSeconds)),
    )
    let shards = pack(checks, count)
    // Two long checks can put a shard over the target although the total
    // fits. A check that alone is over the target gets no extra shards.
    const limit = Math.max(shardTargetSeconds, checks[0].seconds)
    while (
      count < most &&
      Math.max(...shards.map((item) => item.seconds)) > limit
    )
      shards = pack(checks, ++count)
    for (const item of shards) {
      item.ids.sort()
      item.seconds = Math.round(item.seconds)
    }
    out[profile] = shards
  }
  return out
}

// The runner minutes of the shards: setup and tests of each shard, and the
// Storybook build when a story runs.
export function shardMinutes(shards) {
  let minutes = 0
  for (const [profile, list] of Object.entries(shards))
    for (const item of list)
      minutes += profiles[profile].setupMinutes + item.seconds / 60
  if (shards.storybook || shards.visual) minutes += storybookBuildMinutes
  return Math.round(minutes * 10) / 10
}
