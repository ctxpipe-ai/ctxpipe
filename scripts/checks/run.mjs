import { mkdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

import { hostPins } from "../ci/vitest-launch.mjs"
import { listChecks, runners } from "./families.mjs"
import { hostWorkers, setLogDirectory } from "./log.mjs"
import { prepare } from "./prerequisites.mjs"
import { writesCheckout } from "./projects.mjs"
import { writeTrace } from "./trace.mjs"

// Runs the given check ids and writes one result record per id
// (schema/result.v1.schema.json) as NDJSON to stdout. Usage:
//   run.mjs [--trace <dir>] [--manifest <file>] [--logs <dir>] [ids-file]
// Without ids-file, the ids come from stdin, one per line. With --trace, it
// also writes <dir>/trace.json.gz (schema/trace.v1.schema.json). With
// --manifest, it reads the checks from that manifest (the output of
// list.mjs) and does not list them. Thus a step that holds a credential for
// its checks can list them in an earlier step, without the credential.
// With --logs, it writes the logs of the checks to that folder, not to
// .ci-results/checks.
// It sets TZ=UTC and LANG=C.UTF-8 (and LC_ALL, which wins over LANG) for
// each check, so that the time zone and the locale of the host cannot change
// a result; a portable check (manifest.v1.schema.json) depends on it.
// It first makes or verifies the prerequisites of the checks
// (prerequisites.mjs). A check whose prerequisite fails does not run.
// It runs the checks in phases (`phaseOf`). With a host cap of workers
// (VITEST_MAX_WORKERS, which factory check sets), the families of a phase run
// at the same time, and share the slots of the runner (`withSlot`): an image
// build, a policy test and a Vitest lane wait on different resources. Without
// it, as in CI, it runs one family after another.
// This is the subset path. It does not compare the executed files with the
// full CI inventory or the failure baseline; test-suite.mjs still does that.
Object.assign(process.env, hostPins)
// The phase of a check. The phases run in the order of the loop below; the
// checks of a phase can run at the same time. A package build writes the
// checkout (`writesCheckout`), so it runs alone, first. The tests of the CI
// scripts (`policy:tests-*`) write fixtures into the checkout (apps/ui), which
// the other checks read, so they run together before them, as CI runs them
// three at a time. The OrgBench smoke tier waits in blocking calls, so it runs
// last.
const phaseOf = (check) =>
  writesCheckout(check)
    ? "writes"
    : check.family === "policy" && check.lane.startsWith("tests-")
      ? "tests"
      : check.family === "eval"
        ? "eval"
        : "other"
try {
  const args = process.argv.slice(2)
  const traceAt = args.indexOf("--trace")
  const trace = traceAt === -1 ? undefined : resolve(args[traceAt + 1] ?? "")
  if (traceAt !== -1) args.splice(traceAt, 2)
  const manifestAt = args.indexOf("--manifest")
  const manifest = manifestAt === -1 ? undefined : args[manifestAt + 1]
  if (manifestAt !== -1) args.splice(manifestAt, 2)
  const logsAt = args.indexOf("--logs")
  const logs = logsAt === -1 ? undefined : args[logsAt + 1]
  if (logsAt !== -1) args.splice(logsAt, 2)
  if (
    args.length > 1 ||
    (traceAt !== -1 && !trace.length) ||
    (manifestAt !== -1 && !manifest) ||
    (logsAt !== -1 && !logs)
  )
    throw new Error(
      "Usage: run.mjs [--trace <dir>] [--manifest <file>] [--logs <dir>] [ids-file]",
    )
  if (logs) setLogDirectory(resolve(logs))
  // Read stdin as a stream: the ids can arrive after the runner starts, and
  // a synchronous read of an empty pipe fails with EAGAIN.
  const input = args[0]
    ? readFileSync(args[0], "utf8")
    : await new Response(process.stdin).text()
  const ids = [
    ...new Set(
      input
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ]
  if (!ids.length) throw new Error("no check ids given")
  let failed = false
  const emit = (record) => {
    if (record.status === "failed" || record.status === "error") failed = true
    process.stdout.write(`${JSON.stringify({ schemaVersion: 1, ...record })}\n`)
  }
  const unrun = (id, message, origin) =>
    emit({ id, status: "error", durationMs: 0, cases: [], origin, message })
  const { checks } = manifest
    ? JSON.parse(readFileSync(manifest, "utf8"))
    : await listChecks()
  const known = new Map(checks.map((c) => [c.id, c]))
  const selected = []
  for (const id of ids) {
    if (known.has(id)) selected.push(known.get(id))
    else unrun(id, "Unknown check id", "runner")
  }
  // Only the `converter` prerequisite of this run names the converter.
  delete process.env.CTXPIPE_CONVERT
  delete process.env.CTXPIPE_CONVERT_TMP
  const missing = await prepare(
    selected.flatMap((check) => check.prerequisites ?? []),
    { CTXPIPE_CHECK_RUN: "1" },
  )
  // On a Mac, the converter is a script that runs the Linux build in a
  // container (prerequisites/converter.mjs). A pass of the run counts in CI
  // only when each test ran that script. So when something replaced it during
  // the run, the checks that can start it get no pass.
  const converter = process.env.CTXPIPE_CONVERT
  const readConverter = () => {
    try {
      return converter ? readFileSync(converter, "utf8") : ""
    } catch {
      return undefined
    }
  }
  const converterScript = readConverter()
  const usesConverter = new Set(
    selected
      .filter((check) => check.prerequisites?.includes("converter"))
      .map((check) => check.id),
  )
  // The groups of checks: one for each family of each phase, and one for each
  // package build.
  const groups = []
  for (const check of selected) {
    const need = (check.prerequisites ?? []).find((name) => missing.has(name))
    if (need) {
      unrun(
        check.id,
        `Prerequisite ${need} failed: ${missing.get(need)}`,
        "prerequisite",
      )
      continue
    }
    const phase = phaseOf(check)
    const group =
      phase !== "writes" &&
      groups.find((g) => g.phase === phase && g.family === check.family)
    if (group) group.checks.push(check)
    else groups.push({ phase, family: check.family, checks: [check] })
  }
  const results = []
  const runGroup = async ({ family, checks }) => {
    try {
      const result = await runners[family](checks, trace)
      const replaced = readConverter() !== converterScript
      for (const record of result.records)
        if (
          replaced &&
          record.status === "passed" &&
          usesConverter.has(record.id)
        )
          unrun(
            record.id,
            `Something replaced or removed the script of the file converter (${converter}) during the run, so a test can have run another converter. The pass does not count. Run the check again.`,
            "runner",
          )
        else emit(record)
      results.push(result)
    } catch (error) {
      for (const { id } of checks)
        unrun(id, `The ${family} run failed: ${error.message}`, "runner")
    }
  }
  for (const phase of ["writes", "tests", "other", "eval"]) {
    const inPhase = groups.filter((group) => group.phase === phase)
    if (hostWorkers() > 1 && phase !== "writes")
      await Promise.all(inPhase.map(runGroup))
    else for (const group of inPhase) await runGroup(group)
  }
  const traced = results.flatMap((result) => result.traced ?? [])
  const traceFailed = results.some((result) => result.traceFailed)
  // The time of each check that ran but has no trace record.
  const tracedIds = new Set(traced.map(({ id }) => id))
  const durations = {}
  for (const { id, status, durationMs } of results.flatMap(
    (result) => result.records,
  ))
    if (status !== "error" && !tracedIds.has(id)) durations[id] = durationMs
  // A partial trace would hide the cases of the failed lane, so write none.
  if (trace && !traceFailed)
    try {
      mkdirSync(trace, { recursive: true })
      writeTrace(join(trace, "trace.json.gz"), traced, undefined, durations)
    } catch (error) {
      process.stderr.write(`No trace written: ${error.message}\n`)
    }
  process.exitCode = failed ? 1 : 0
} catch (error) {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
}
