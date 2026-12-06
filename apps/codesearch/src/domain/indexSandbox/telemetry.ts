/**
 * The telemetry of an index run (ADR-081, decision 3): spans and logs over
 * OTLP/HTTP to the intake of the runs, `OTEL_EXPORTER_OTLP_ENDPOINT` of the
 * task definition. No metrics: the intake accepts none. Each record has the
 * random run id of the config object as the resource attribute
 * `index_run.id`, and no trace context of the broker: each run starts a new
 * trace. The intake treats each record as untrusted. With no endpoint (the
 * CDK and Compose), the runner exports nothing: the run report carries the
 * timings and the skip reasons.
 */
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { resourceFromAttributes } from "@opentelemetry/resources"
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base"
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node"
import { type DrainContext, initLogger } from "evlog"
import { createOTLPDrain } from "evlog/otlp"
import { createDrainPipeline } from "evlog/pipeline"

import { codesearchLogRedact } from "../../observability/logger.js"

export function startRunnerTelemetry(input: {
  endpoint: string | undefined
  runId: string
}): { shutdown: () => Promise<void> } {
  const service = "codesearch-index-runner"
  const endpoint = input.endpoint?.trim().replace(/\/+$/, "")
  if (!endpoint) {
    initLogger({ env: { service }, pretty: false, redact: codesearchLogRedact })
    return { shutdown: async () => {} }
  }
  const resource = { "service.name": service, "index_run.id": input.runId }
  const tracerProvider = new NodeTracerProvider({
    resource: resourceFromAttributes(resource),
    spanProcessors: [
      new BatchSpanProcessor(
        new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
      ),
    ],
  })
  tracerProvider.register()
  const drain = createDrainPipeline<DrainContext>({
    batch: { size: 50, intervalMs: 5000 },
    retry: { maxAttempts: 3, backoff: "exponential", initialDelayMs: 1000 },
  })(
    createOTLPDrain({
      endpoint,
      serviceName: service,
      resourceAttributes: { "index_run.id": input.runId },
    }),
  )
  initLogger({
    env: { service },
    pretty: false,
    redact: codesearchLogRedact,
    drain,
  })
  return {
    shutdown: async () => {
      await Promise.allSettled([tracerProvider.shutdown(), drain.flush()])
    },
  }
}
