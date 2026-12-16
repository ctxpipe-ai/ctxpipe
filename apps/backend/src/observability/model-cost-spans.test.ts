import { ROOT_CONTEXT, TraceFlags, trace } from "@opentelemetry/api"
import { afterEach, expect, it, vi } from "vitest"

import { parseEnv } from "../config/env.js"
import { modelCosts } from "./model-cost-spans.js"
import { initOtel, shutdownOtel } from "./otel.js"

afterEach(async () => {
  await shutdownOtel()
  trace.disable()
  modelCosts.clear()
  vi.unstubAllEnvs()
})

it.each([
  { sampler: "", exported: true },
  { sampler: "always_on", exported: true },
  { sampler: "parentbased_always_on", exported: false },
  { sampler: "always_off", exported: false },
  { sampler: "traceidratio", ratio: "0", exported: false },
])(
  "counts a cost when the client asks for no sampling ($sampler)",
  ({ sampler, ratio = "", exported }) => {
    vi.stubEnv("OTEL_TRACES_SAMPLER", sampler)
    vi.stubEnv("OTEL_TRACES_SAMPLER_ARG", ratio)
    trace.disable()
    initOtel(
      parseEnv({
        DATABASE_URL: "postgres://test",
        AUTH_SECRET: "test-secret-0123456789-0123456789",
      }),
    )
    // The context that a request with `traceparent: 00-…-…-00` gives.
    const unsampled = trace.setSpanContext(ROOT_CONTEXT, {
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
      traceFlags: TraceFlags.NONE,
      isRemote: true,
    })
    const span = trace.getTracer("test").startSpan(
      "jev.decide",
      {
        startTime: new Date("2026-12-01T10:20:00Z"),
        attributes: { "ctxpipe.org.id": "org_1", "gen_ai.usage.cost": 0.5 },
      },
      unsampled,
    )
    span.end()
    // The export follows the sampler of the operator, the cost does not.
    expect(span.spanContext().traceFlags === TraceFlags.SAMPLED).toBe(exported)
    expect([...modelCosts.values()]).toEqual([
      {
        orgId: "org_1",
        hour: Date.parse("2026-12-01T10:00:00Z"),
        stage: "jev.decide",
        usd: 0.5,
        writtenUsd: 0,
      },
    ])
  },
)
