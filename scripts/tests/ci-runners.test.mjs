import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { parse } from "yaml"

function check(files) {
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-runners-"))
  try {
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(directory, name), text)
    }
    return spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../ci/check-runners.mjs", import.meta.url)),
        directory,
      ],
      { encoding: "utf8" },
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test("the GitHub-hosted arm64 label passes without a reason", () => {
  const result = check({
    "a.yaml": "jobs:\n  a:\n    runs-on: ubuntu-26.04-arm\n",
  })
  assert.equal(result.status, 0, result.stderr)
  // The weekly dependency batch moves the label to the next image.
  const next = check({
    "a.yaml": "jobs:\n  a:\n    runs-on: ubuntu-28.04-arm\n",
  })
  assert.equal(next.status, 0, next.stderr)
})

test("a Blacksmith label needs a reason", () => {
  const bare = check({
    "a.yaml": "jobs:\n  a:\n    runs-on: blacksmith-4vcpu-ubuntu-2404-arm\n",
  })
  assert.equal(bare.status, 1)
  assert.match(bare.stderr, /a\.yaml:3/)
  const reason = check({
    "a.yaml":
      "jobs:\n  a:\n    # runner: it needs 32 GB of memory\n    runs-on: blacksmith-8vcpu-ubuntu-2404-arm\n",
  })
  assert.equal(reason.status, 0, reason.stderr)
})

test("an x64 label needs a reason", () => {
  const bare = check({
    "a.yaml": "jobs:\n  a:\n    runs-on: ubuntu-24.04\n",
  })
  assert.equal(bare.status, 1)
  const same = check({
    "a.yaml":
      "jobs:\n  a:\n    runs-on: ubuntu-24.04 # runner: it builds the amd64 image\n",
  })
  assert.equal(same.status, 0, same.stderr)
  const empty = check({
    "a.yaml": "jobs:\n  a:\n    # runner:\n    runs-on: ubuntu-24.04\n",
  })
  assert.equal(empty.status, 1)
})

test("ubuntu-latest and an expression need a reason", () => {
  const latest = check({
    "a.yaml": "jobs:\n  a:\n    runs-on: ubuntu-latest\n",
  })
  assert.equal(latest.status, 1)
  const expression = check({
    "a.yml": "jobs:\n  a:\n    runs-on: $" + "{{ matrix.os }}\n",
  })
  assert.equal(expression.status, 1)
})

test("the repository workflows pass", () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../ci/check-runners.mjs", import.meta.url))],
    { encoding: "utf8", cwd: fileURLToPath(new URL("../..", import.meta.url)) },
  )
  assert.equal(result.status, 0, result.stderr)
})

const ci = parse(
  readFileSync(
    fileURLToPath(new URL("../../.github/workflows/ci.yaml", import.meta.url)),
    "utf8",
  ),
).jobs

// Each job of each workflow, as [<file>#<job>, job, workflow].
const directory = fileURLToPath(
  new URL("../../.github/workflows/", import.meta.url),
)
const allJobs = readdirSync(directory)
  .filter((file) => /\.ya?ml$/.test(file))
  .flatMap((file) => {
    const workflow = parse(readFileSync(join(directory, file), "utf8"))
    return Object.entries(workflow.jobs).map(([name, job]) => [
      `${file}#${name}`,
      job,
      workflow,
    ])
  })

test("no job uses a Blacksmith action", () => {
  // Each job runs on a GitHub-hosted runner (ADR-065), and a Blacksmith
  // action (checkout, builder, sticky disk) needs a Blacksmith runner.
  for (const [name, job] of allJobs)
    for (const step of job.steps ?? [])
      assert.doesNotMatch(step.uses ?? "", /^useblacksmith\//, name)
})

test("the toolchain record and the git lanes use the pinned git", () => {
  // The Merge gate manifest job records git (major and minor) for every key.
  // An update of the runner image can change its git version, so the
  // manifest job and each job that runs a lane with git in its key put
  // the pinned git first on PATH.
  for (const job of [
    "merge-gate-manifest",
    "test-shards",
    "package-tests",
    "upgrade-from-previous-release",
  ])
    assert.ok(
      ci[job].steps.some((step) => step.uses === "./.github/actions/git"),
      job,
    )
})

test("Merge gate plan and Merge gate share one cache store", () => {
  // The plan job restores the merge-gate-pr cache that Merge gate saves.
  assert.equal(ci["merge-gate-plan"]["runs-on"], ci["merge-gate"]["runs-on"])
})

// The workflow that fills the caches of main for the pull request jobs.
const caches = parse(
  readFileSync(
    fileURLToPath(
      new URL("../../.github/workflows/main-caches.yaml", import.meta.url),
    ),
    "utf8",
  ),
)
const uses = (job, prefix) =>
  job.steps?.find((step) => step.uses?.startsWith(prefix))

test("a lockfile change on main fills the pnpm store of the pull request jobs", () => {
  // setup-node keys the pnpm store by the OS, the architecture and the
  // lockfile. A later push must not cancel a fill. Each job of a pull
  // request workflow restores it.
  assert.deepEqual(caches.on.push.branches, ["main"])
  assert.ok(caches.on.push.paths.includes("pnpm-lock.yaml"))
  assert.ok(caches.on.push.paths.includes(".node-version"))
  assert.notEqual(caches.concurrency["cancel-in-progress"], true)
  const fill = caches.jobs["github-cache"]
  assert.equal(fill["runs-on"], "ubuntu-26.04-arm")
  assert.ok(
    fill.steps.some((step) => step.run === "pnpm install --frozen-lockfile"),
  )
  const restorers = []
  for (const [name, job, workflow] of allJobs) {
    if (!("pull_request" in (workflow.on ?? {}))) continue
    const setup = uses(job, "actions/setup-node@")
    if (setup?.with?.cache !== "pnpm") continue
    assert.equal(job["runs-on"], fill["runs-on"], name)
    assert.deepEqual(setup.with, uses(fill, "actions/setup-node@").with, name)
    restorers.push(name)
  }
  assert.ok(restorers.length > 0)
})
