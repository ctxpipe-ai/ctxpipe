import { execFileSync, spawnSync } from "node:child_process"
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  markExitFailure,
  reportSuites,
  suiteRecord,
} from "../../../scripts/checks/lanes.mjs"
import {
  freshParts,
  laneChecks,
  writeTrace,
} from "../../../scripts/checks/trace.mjs"

const cwd = fileURLToPath(new URL("../", import.meta.url))
const root = fileURLToPath(new URL("../../../", import.meta.url))
const require = createRequire(join(cwd, "package.json"))
try {
  // --node <file> and --bun <file> select files; repeat each flag as needed.
  // Without file arguments, run both full lanes.
  // --list prints the test files of each runtime as JSON and runs nothing.
  // --trace <dir> --commit <sha> also writes <dir>/trace.json.gz: the trace
  // records of the Node runtime and the time of each Bun check
  // (scripts/checks/README.md). The commit is an argument, because
  // the Docker test image has no .git directory.
  // --records <dir> also writes <dir>/records.ndjson: one result record for
  // each test file (scripts/checks/schema/result.v1.schema.json), for the
  // merge gate and the result store.
  const args = process.argv.slice(2)
  const listOnly = args.includes("--list")
  const option = (name) =>
    args.includes(name) ? args[args.indexOf(name) + 1] : undefined
  const trace = option("--trace")
  const commit = option("--commit")
  const records = option("--records")
  if (
    (trace === undefined) !== (commit === undefined) ||
    (listOnly && (trace || records))
  )
    throw new Error(
      "Usage: run-vitest-contracts.mjs [--list | [--trace <dir> --commit <sha>] [--records <dir>]] [--node <file>] [--bun <file>]",
    )
  if (records) {
    mkdirSync(records, { recursive: true })
    writeFileSync(join(records, "records.ndjson"), "")
  }
  if (!listOnly)
    for (const binary of ["node", "bun", "git"]) {
      process.stdout.write(
        `${binary}: ${execFileSync(binary, ["--version"], { encoding: "utf8" }).trim()}\n`,
      )
    }
  const files = readdirSync(join(cwd, "src"), { recursive: true })
    .filter((file) => typeof file === "string" && file.endsWith(".test.ts"))
    .map((file) => `src/${file}`)
  const bun = [
    "src/domain/repositories/checkoutLock.test.ts",
    "src/domain/repositories/globFiles.test.ts",
    "src/routes/repo.test.ts",
    "src/domain/indexing/scipIndexers.native.test.ts",
    "src/domain/indexing/scipIndexers.realIndexers.test.ts",
    "src/domain/indexSandbox/runner.test.ts",
    "src/domain/indexing/scipIndexers.repositoryCode.traps.test.ts",
    "src/domain/sandbox/sandbox.realPath.traps.test.ts",
    "src/domain/sandbox/volumeLock.test.ts",
    "src/domain/indexing/phases.credentials.test.ts",
    "src/domain/indexing/phases.plainGit.test.ts",
    "src/domain/indexing/phases.gitlabToken.test.ts",
    "src/domain/indexing/phases.worktrees.test.ts",
    "src/domain/indexing/phases.brokerGit.test.ts",
    "src/domain/indexing/phases.shardStore.test.ts",
    "src/domain/indexing/phases.indexSandbox.test.ts",
    "src/cutover/cutover.test.ts",
  ]
  for (const file of bun)
    if (!files.includes(file)) throw new Error(`Missing Bun contract: ${file}`)
  const inventoryByRuntime = {
    node: files.filter((file) => !bun.includes(file)).sort(),
    bun: [...bun].sort(),
  }
  const selection = { node: [], bun: [] }
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== "--node" && args[index] !== "--bun") continue
    const runtime = args[index].slice(2)
    const file = args[++index]
    if (!inventoryByRuntime[runtime].includes(file))
      throw new Error(`Unknown ${runtime} test file: ${file}`)
    if (!selection[runtime].includes(file)) selection[runtime].push(file)
  }
  const selectedFiles =
    selection.node.length || selection.bun.length
      ? selection
      : inventoryByRuntime
  if (listOnly) {
    process.stdout.write(`${JSON.stringify(selectedFiles)}\n`)
    process.exit()
  }
  const vitest = join(
    dirname(require.resolve("vitest/package.json")),
    "vitest.mjs",
  )
  const directory = join(root, ".ci-results", "codesearch")
  mkdirSync(directory, { recursive: true })
  const baseline = join(directory, "no-allowed-failures.json")
  writeFileSync(baseline, JSON.stringify({ version: 1, failures: [] }))
  let failed = false
  // The trace: the records of the Node runtime, and the time of each Bun
  // check, which has no trace record (`durations`), so that the nightly plan
  // holds it as traced (scripts/checks/README.md, Traces).
  let traced
  const durations = {}
  for (const runtime of ["node", "bun"]) {
    const selected = selectedFiles[runtime]
    if (!selected.length) continue
    const report = join(directory, `${runtime}.json`)
    const inventory = join(directory, `${runtime}-inventory.json`)
    writeFileSync(inventory, JSON.stringify(selected, null, 2))
    rmSync(report, { force: true })
    // Bun has no V8 inspector, so only the Node runtime has a trace.
    const parts =
      trace && runtime === "node"
        ? freshParts(join(trace, "parts-codesearch"), "codesearch")
        : undefined
    const result = spawnSync(
      runtime,
      [
        vitest,
        "run",
        ...selected,
        "--reporter=default",
        "--reporter=json",
        `--outputFile=${report}`,
        ...(parts
          ? [`--reporter=${join(root, "scripts/checks/trace-reporter.mjs")}`]
          : []),
      ],
      {
        cwd,
        stdio: "inherit",
        timeout: 600_000,
        env: parts
          ? { ...process.env, CTXPIPE_TRACE_PARTS: parts }
          : process.env,
      },
    )
    if (result.error || result.signal)
      throw new Error(
        `Codesearch ${runtime} did not finish: ${result.error?.message ?? result.signal}`,
      )
    const checked = spawnSync(
      "node",
      [
        join(root, "scripts/ci/check-test-report.mjs"),
        report,
        baseline,
        String(result.status),
        inventory,
      ],
      {
        cwd,
        stdio: "inherit",
      },
    )
    if (checked.status !== 0) failed = true
    // The records and the trace are data only: an error here never changes
    // the result. A file without a suite in the report gets an error record.
    let fileRecords = []
    try {
      let suites = new Map()
      try {
        suites = reportSuites(report)
      } catch {}
      const lane = runtime === "bun" ? "codesearch-bun" : "codesearch"
      fileRecords = selected.map((file) =>
        suiteRecord(
          `vitest:${lane}:apps/codesearch/${file}`,
          suites.get(`apps/codesearch/${file}`),
        ),
      )
    } catch (error) {
      process.stderr.write(`No result records: ${error.message}\n`)
    }
    if (records)
      try {
        const lines = markExitFailure(
          fileRecords,
          checked.status === 0 ? result : { status: checked.status },
        )
        appendFileSync(
          join(records, "records.ndjson"),
          lines
            .map(
              (record) =>
                `${JSON.stringify({ schemaVersion: 1, ...record })}\n`,
            )
            .join(""),
        )
      } catch (error) {
        process.stderr.write(`No result records written: ${error.message}\n`)
      }
    // The time of each Bun check, which has no trace record.
    if (trace && runtime === "bun")
      for (const record of fileRecords)
        if (record.status !== "error") durations[record.id] = record.durationMs
    try {
      if (parts) traced = laneChecks(parts, "codesearch")
    } catch (error) {
      process.stderr.write(`No trace for ${runtime}: ${error.message}\n`)
    }
  }
  if (trace && (traced || Object.keys(durations).length))
    try {
      writeTrace(join(trace, "trace.json.gz"), traced ?? [], commit, durations)
    } catch (error) {
      process.stderr.write(`No trace written: ${error.message}\n`)
    }
  process.exitCode = failed ? 1 : 0
} catch (error) {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
}
