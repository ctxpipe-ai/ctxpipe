/**
 * The telemetry of an index run in a sandbox. The sandbox exports no
 * telemetry (the CTO decision of 2026-12-06): the run report is its only
 * account of the run. So the broker emits the spans and the logs of the run
 * from the parsed, strict report, under its own span of the run. The report
 * schema holds only values of closed lists and integers, and only these go
 * into the telemetry.
 */
import type { Task } from "@aws-sdk/client-ecs"
import { SpanStatusCode, trace } from "@opentelemetry/api"

import { tryEmitIndexEvent } from "../../observability/indexingLog.js"
import { SKIP_REASONS } from "../indexing/scipIndexers.js"
import type { IndexRunReport } from "./contract.js"

/** The start of the task of a run: see `recordTaskStart`. */
type TaskStart = {
  startMs: number
  pullMs: number
  startKind: "warm" | "cold"
}

/**
 * Records the start of the task of a run on the active span (the span of the
 * run), from the task times of the last DescribeTasks answer: `start_ms` from
 * the creation of the task to the start of the runner, and `pull_ms` of the
 * image. The start kind is `warm` when the pull took less than 5 s: the image was
 * already on the instance. On Managed Instances (2026-12-11), a pull took
 * 0.2 s on a warm instance, 42 s for a first pull of the image, and 50 s on a
 * new instance. Limit: DescribeTasks names no new instance, and the broker
 * has no right to read the container instances. So `cold` also covers the
 * first pull of a new image on an instance that is already up. A task that did
 * not start its runner gives no start.
 */
export function recordTaskStart(
  task: Pick<
    Task,
    "createdAt" | "pullStartedAt" | "pullStoppedAt" | "startedAt"
  >,
): TaskStart | undefined {
  const { createdAt, pullStartedAt, pullStoppedAt, startedAt } = task
  if (!createdAt || !pullStartedAt || !pullStoppedAt || !startedAt)
    return undefined
  const pullMs = pullStoppedAt.getTime() - pullStartedAt.getTime()
  const start: TaskStart = {
    startMs: startedAt.getTime() - createdAt.getTime(),
    pullMs,
    startKind: pullMs < 5000 ? "warm" : "cold",
  }
  trace.getActiveSpan()?.setAttributes({
    "index.sandbox.start_ms": start.startMs,
    "index.sandbox.pull_ms": start.pullMs,
    "index.sandbox.start_kind": start.startKind,
  })
  return start
}

/**
 * Emits one span for each entry of the report, in the active context (the
 * span of the run), and the logs of the run. The span names and attributes
 * are those of the in-process indexers (`scip.indexer.process`,
 * `scip.indexer`, `scip.outcome`). Each skip that the step counted logs
 * `codesearch.index.scip.skipped` once, as the in-process indexers log one
 * for the checkout or for each root: the SCIP dashboard counts them. The runner
 * runs the entries one after the other, so the spans follow each other,
 * from `totalMs` before `endedAtMs` (the end of the task). The report log
 * also holds the start of the task (`recordTaskStart`), if the run has one,
 * and the attempt of the run (each attempt before it found no instance).
 */
export function emitRunReport(
  report: IndexRunReport,
  endedAtMs: number,
  taskStart?: TaskStart,
  attempt = 1,
): void {
  const tracer = trace.getTracer("codesearch")
  let at = endedAtMs - report.totalMs
  const counts = { indexed: 0, skipped: 0, failed: 0 }
  for (const entry of report.indexers) {
    counts[entry.outcome] += 1
    const span =
      entry.indexer === "zoekt"
        ? tracer.startSpan("zoekt.index", {
            startTime: at,
            attributes: {
              "zoekt.outcome": entry.outcome,
              "zoekt.duration_ms": entry.durationMs,
            },
          })
        : tracer.startSpan("scip.indexer.process", {
            startTime: at,
            attributes: {
              "scip.indexer": entry.indexer,
              "scip.outcome": entry.outcome,
              ...(entry.skipReason
                ? { "scip.skip_reason": entry.skipReason }
                : {}),
              "scip.duration_ms": entry.durationMs,
            },
          })
    if (entry.outcome === "failed")
      span.setStatus({ code: SpanStatusCode.ERROR })
    at += entry.durationMs
    span.end(at)
    if (entry.indexer !== "zoekt")
      for (const reason of SKIP_REASONS) {
        // A skipped step whose count the runner cut (the skip budget of the
        // report) still logs the skip of the whole step once.
        const times =
          entry.skips?.[reason] ?? (reason === entry.skipReason ? 1 : 0)
        for (let time = 0; time < times; time += 1)
          tryEmitIndexEvent("codesearch.index.scip.skipped", {
            indexerId: entry.indexer,
            reason,
          })
      }
  }
  tryEmitIndexEvent("codesearch.index.sandbox.report", {
    runId: report.runId,
    totalMs: report.totalMs,
    ...counts,
    ...taskStart,
    attempt,
  })
}
