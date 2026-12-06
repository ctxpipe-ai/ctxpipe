/**
 * The telemetry of an index run in a sandbox. The sandbox exports no
 * telemetry (the CTO decision of 2026-12-06): the run report is its only
 * account of the run. So the broker emits the spans and the logs of the run
 * from the parsed, strict report, under its own span of the run. The report
 * schema holds only values of closed lists and integers, and only these go
 * into the telemetry.
 */
import { SpanStatusCode, trace } from "@opentelemetry/api"

import { tryEmitIndexEvent } from "../../observability/indexingLog.js"
import { SKIP_REASONS } from "../indexing/scipIndexers.js"
import type { IndexRunReport } from "./contract.js"

/**
 * Emits one span for each entry of the report, in the active context (the
 * span of the run), and the logs of the run. The span names and attributes
 * are those of the in-process indexers (`scip.indexer.process`,
 * `scip.indexer`, `scip.outcome`). Each skip that the step counted logs
 * `codesearch.index.scip.skipped` once, as the in-process indexers log one
 * for the checkout or for each root: the SCIP dashboard counts them. The runner
 * runs the entries one after the other, so the spans follow each other,
 * from `totalMs` before `endedAtMs` (the end of the task).
 */
export function emitRunReport(report: IndexRunReport, endedAtMs: number): void {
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
  })
}
