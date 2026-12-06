import { SpanStatusCode, trace } from "@opentelemetry/api"
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node"
import { initLogger } from "evlog"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"

import type { IndexRunReport } from "./contract.js"
import { emitRunReport } from "./runTelemetry.js"

/*
 * The sandbox exports no telemetry (the CTO decision of 2026-12-06): the
 * broker emits the spans and the logs of a run from its parsed, strict run
 * report, under its own span of the run.
 */

const exporter = new InMemorySpanExporter()
const provider = new NodeTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
})
const events: Array<Record<string, unknown>> = []

beforeAll(() => {
  provider.register()
  initLogger({
    env: { service: "codesearch-test", environment: "test" },
    pretty: false,
    silent: true,
    drain: (ctx) => {
      events.push(ctx.event as Record<string, unknown>)
    },
  })
})
afterEach(() => {
  exporter.reset()
  events.length = 0
})
afterAll(() => provider.shutdown())

const report: IndexRunReport = {
  version: 1,
  runId: "0123456789abcdef0123456789abcdef",
  indexers: [
    {
      indexer: "go",
      outcome: "indexed",
      skips: { no_module: 2, build_failed: 1 },
      durationMs: 1200,
    },
    {
      indexer: "php",
      outcome: "skipped",
      skipReason: "no_vendor_directory",
      skips: { no_vendor_directory: 1 },
      durationMs: 30,
    },
    {
      indexer: "rust",
      outcome: "failed",
      failure: { class: "exit", exitCode: 101 },
      skips: { build_failed: 1 },
      durationMs: 400,
    },
    {
      indexer: "typescript",
      outcome: "skipped",
      skipReason: "timeout",
      skips: { timeout: 3 },
      durationMs: 152_000,
    },
    // The runner cut its counts: the skip budget of the report was used.
    {
      indexer: "dart",
      outcome: "skipped",
      skipReason: "no_package",
      durationMs: 5,
    },
    { indexer: "zoekt", outcome: "indexed", durationMs: 900 },
  ],
  totalMs: 160_000,
}

/** Emits the report under a parent span, as the broker does. */
function emitUnderRun(endedAtMs: number) {
  trace.getTracer("test").startActiveSpan("index.sandbox.run", (parent) => {
    emitRunReport(report, endedAtMs)
    parent.end()
  })
  const spans = exporter.getFinishedSpans()
  const parent = spans.find((span) => span.name === "index.sandbox.run")
  if (!parent) throw new Error("no parent span")
  return { parent, children: spans.filter((span) => span !== parent) }
}

describe("emitRunReport", () => {
  it("emits one span for each entry, under the span of the run", () => {
    const { parent, children } = emitUnderRun(Date.now())
    expect(children.map((span) => span.name)).toEqual([
      "scip.indexer.process",
      "scip.indexer.process",
      "scip.indexer.process",
      "scip.indexer.process",
      "scip.indexer.process",
      "zoekt.index",
    ])
    for (const child of children) {
      expect(child.parentSpanContext?.spanId).toBe(parent.spanContext().spanId)
      expect(child.spanContext().traceId).toBe(parent.spanContext().traceId)
    }
  })

  it("gives each span the names of the in-process indexers, and only enum values and integers", () => {
    const { children } = emitUnderRun(Date.now())
    expect(children.map((span) => span.attributes)).toEqual([
      {
        "scip.indexer": "go",
        "scip.outcome": "indexed",
        "scip.duration_ms": 1200,
      },
      {
        "scip.indexer": "php",
        "scip.outcome": "skipped",
        "scip.skip_reason": "no_vendor_directory",
        "scip.duration_ms": 30,
      },
      {
        "scip.indexer": "rust",
        "scip.outcome": "failed",
        "scip.duration_ms": 400,
      },
      {
        "scip.indexer": "typescript",
        "scip.outcome": "skipped",
        "scip.skip_reason": "timeout",
        "scip.duration_ms": 152_000,
      },
      {
        "scip.indexer": "dart",
        "scip.outcome": "skipped",
        "scip.skip_reason": "no_package",
        "scip.duration_ms": 5,
      },
      { "zoekt.outcome": "indexed", "zoekt.duration_ms": 900 },
    ])
    expect(children.map((span) => span.status.code)).toEqual([
      SpanStatusCode.UNSET,
      SpanStatusCode.UNSET,
      SpanStatusCode.ERROR,
      SpanStatusCode.UNSET,
      SpanStatusCode.UNSET,
      SpanStatusCode.UNSET,
    ])
    // A failed entry gets no free-text message: the report has none.
    expect(children[2]?.status.message).toBeUndefined()
  })

  it("places the spans one after the other, with their durations, from totalMs before the end of the run", () => {
    const endedAtMs = 1_800_000_000_000
    const { children } = emitUnderRun(endedAtMs)
    const ms = (time: [number, number]) => time[0] * 1000 + time[1] / 1e6
    const starts = children.map((span) => ms(span.startTime))
    const ends = children.map((span) => ms(span.endTime))
    expect(starts[0]).toBe(endedAtMs - report.totalMs)
    for (let index = 1; index < children.length; index += 1)
      expect(starts[index]).toBe(ends[index - 1])
    expect(ends.map((end, index) => end - (starts[index] ?? 0))).toEqual([
      1200, 30, 400, 152_000, 5, 900,
    ])
  })

  // The SCIP dashboard counts one skip for each root, as the in-process
  // indexers log them: so the broker logs each counted skip once.
  it("logs each counted skip as the in-process indexers do, and the run report in numbers", () => {
    emitUnderRun(Date.now())
    expect(
      events
        .filter((event) => event.step === "codesearch.index.scip.skipped")
        .map(({ indexerId, reason, root }) => ({ indexerId, reason, root })),
    ).toEqual([
      { indexerId: "go", reason: "build_failed", root: undefined },
      { indexerId: "go", reason: "no_module", root: undefined },
      { indexerId: "go", reason: "no_module", root: undefined },
      { indexerId: "php", reason: "no_vendor_directory", root: undefined },
      { indexerId: "rust", reason: "build_failed", root: undefined },
      { indexerId: "typescript", reason: "timeout", root: undefined },
      { indexerId: "typescript", reason: "timeout", root: undefined },
      { indexerId: "typescript", reason: "timeout", root: undefined },
      { indexerId: "dart", reason: "no_package", root: undefined },
    ])
    expect(events).toContainEqual(
      expect.objectContaining({
        step: "codesearch.index.sandbox.report",
        runId: report.runId,
        totalMs: 160_000,
        indexed: 2,
        skipped: 3,
        failed: 1,
      }),
    )
  })
})
