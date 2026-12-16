import {
  type Context,
  context,
  type Meter,
  metrics,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
  ValueType,
} from "@opentelemetry/api"
import { setGlobalErrorHandler } from "@opentelemetry/core"
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http"
import { RuntimeNodeInstrumentation } from "@opentelemetry/instrumentation-runtime-node"
import {
  defaultResource,
  detectResources,
  envDetector,
  hostDetector,
  processDetector,
  resourceFromAttributes,
} from "@opentelemetry/resources"
import {
  type MetricReader,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics"
import { NodeSDK } from "@opentelemetry/sdk-node"
import {
  AlwaysOnSampler,
  BatchSpanProcessor,
  type ReadableSpan,
  SimpleSpanProcessor,
  type Span,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace-base"

import {
  deploymentEnvironment,
  isPreviewDeployment,
} from "../../../../shared/deployment-environment.js"
import type { Env } from "../config/env.js"
import { baggageWithAttribution, copyAttributionToSpan } from "./attribution.js"
import { BetterAuthSpanFilter } from "./betterAuthSpanFilter.js"
import { ecsTaskId } from "./ecsTask.js"
import { EvlogSpanExporter } from "./evlog-span-exporter.js"
import { exportFailureReport } from "./exportFailures.js"
import { FlushOnDemandMetricReader } from "./flushOnDemandMetricReader.js"
import { ModelCostSpanProcessor } from "./model-cost-spans.js"
import { scrubExportedSpan } from "./scrubDbError.js"
import { redactSecretPath } from "./secretPath.js"

let sdk: NodeSDK | undefined
let spanProcessor: SpanProcessor | undefined
let metricReader: MetricReader | undefined
let started = false
let outgoingFetchInstrumented = false
const reportOtelExportFailure = exportFailureReport("traces and metrics")

/** evlog `service` name. The tracer resource uses the same value. */
export function otelServiceName(
  configured = process.env.OTEL_SERVICE_NAME,
): string {
  const name = configured?.trim()
  return name ? name : "backend"
}

/**
 * The deployment name (`shared/deployment-environment.ts`), else
 * `deployment.environment` in `OTEL_RESOURCE_ATTRIBUTES`, else `production`
 * when NODE_ENV is production, else `development`. The resource and the logs
 * use this name.
 */
export function otelDeploymentEnvironment(
  nodeEnv = process.env.NODE_ENV,
): string {
  const deploymentName = deploymentEnvironment(process.env)
  if (deploymentName) return deploymentName
  const fromAttributes = deploymentEnvironmentAttribute(
    process.env.OTEL_RESOURCE_ATTRIBUTES,
  )
  if (fromAttributes) return fromAttributes
  return nodeEnv === "production" ? "production" : "development"
}

/** Last `deployment.environment` entry. The env detector uses the same rule. */
function deploymentEnvironmentAttribute(
  raw: string | undefined,
): string | undefined {
  if (!raw) return undefined
  let found: string | undefined
  for (const entry of raw.split(",")) {
    const eq = entry.indexOf("=")
    if (eq <= 0) continue
    if (entry.slice(0, eq).trim() !== "deployment.environment") continue
    const value = entry.slice(eq + 1).trim()
    if (!value) continue
    try {
      found = decodeURIComponent(value)
    } catch {
      found = value
    }
  }
  return found
}

/**
 * Tracer and meter resource. Env attributes merge in, then service name,
 * namespace, and deployment environment are pinned to this process. On ECS,
 * `service.instance.id` is the task id, so a metric or a span names the task
 * that wrote it (CTX-1705). The exporters wait for it before they send.
 */
export function backendResource() {
  const attributes = {
    "service.name": otelServiceName(),
    "service.namespace": "ctxpipe",
    "deployment.environment": otelDeploymentEnvironment(),
    ...(process.env.ECS_CONTAINER_METADATA_URI_V4
      ? { "service.instance.id": ecsTaskId() }
      : {}),
  }
  return defaultResource()
    .merge(detectResources({ detectors: [envDetector] }))
    .merge(resourceFromAttributes(attributes))
}

/**
 * The gauge `process.memory.usage`: the resident memory of this process in
 * bytes, read at each metric export. The container limit counts this memory,
 * not the V8 heap (CTX-1705).
 */
export function observeProcessMemory(meter: Meter): void {
  meter
    .createObservableGauge("process.memory.usage", {
      description: "Resident memory (RSS) of this process",
      unit: "By",
      valueType: ValueType.INT,
    })
    .addCallback((result) => result.observe(process.memoryUsage.rss()))
}

const SPAN_URL_KEYS = [
  "url.path",
  "url.full",
  "http.target",
  "http.url",
] as const

/** Strip query, fragment, and userinfo. Secret path segments stay redacted. */
export class AttributionUrlSpanProcessor implements SpanProcessor {
  onStart(span: Span, parentContext: Context): void {
    copyAttributionToSpan(span, parentContext)
    const attributes = (span as { attributes?: Record<string, unknown> })
      .attributes
    if (!attributes) return
    for (const key of SPAN_URL_KEYS) {
      const value = attributes[key]
      if (typeof value !== "string") continue
      const absolute = key === "url.full" || key === "http.url"
      const next = recordedUrl(value, absolute)
      if (next !== value) span.setAttribute(key, next)
    }
  }

  onEnding(span: Span): void {
    scrubExportedSpan(span)
  }

  onEnd(_span: ReadableSpan): void {}

  shutdown(): Promise<void> {
    return Promise.resolve()
  }

  forceFlush(): Promise<void> {
    return Promise.resolve()
  }
}

/**
 * Initialize OpenTelemetry tracing and metrics before other tracing imports.
 * Always starts a tracer so workspace-chat spans can dump to evlog. When
 * OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is set, traces are also exported via
 * OTLP. PR (`pr-N`) metrics flush on demand. Env detection lives in
 * `backendResource`; process and host detectors still run here.
 */
export function initOtel(env: Env): void {
  if (started) return
  const tracesEndpoint = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
  // Record each span. The default sampler follows the `traceparent` header of
  // the client, so a client could turn off the record of its model costs. An
  // operator can still set a sampler, and the model costs follow it.
  const sampler = process.env.OTEL_TRACES_SAMPLER
    ? undefined
    : new AlwaysOnSampler()
  const spanProcessors = [
    new AttributionUrlSpanProcessor(),
    new ModelCostSpanProcessor(),
    new SimpleSpanProcessor(new EvlogSpanExporter()),
  ]

  if (!tracesEndpoint) {
    sdk = new NodeSDK({
      resource: backendResource(),
      resourceDetectors: [processDetector, hostDetector],
      sampler,
      spanProcessors,
    })
    sdk.start()
    started = true
    return
  }

  // A failed span or metric export goes to this handler; it never throws.
  setGlobalErrorHandler((error) => reportOtelExportFailure(error))
  const traceExporter = new OTLPTraceExporter({
    url: tracesEndpoint,
    timeoutMillis: 2_000,
  })
  const batch = new BatchSpanProcessor(traceExporter, {
    exportTimeoutMillis: 2_000,
  })
  spanProcessor = new BetterAuthSpanFilter(batch)
  metricReader = env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT
    ? metricReaderFor(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT)
    : undefined

  sdk = new NodeSDK({
    resource: backendResource(),
    resourceDetectors: [processDetector, hostDetector],
    sampler,
    spanProcessors: [...spanProcessors, spanProcessor],
    instrumentations: [
      new HttpInstrumentation({
        requireParentforOutgoingSpans: true,
        ignoreIncomingRequestHook: () => true,
      }),
      ...("Bun" in globalThis ? [] : [new RuntimeNodeInstrumentation()]),
    ],
    ...(metricReader ? { metricReaders: [metricReader] } : {}),
  })
  sdk.start()
  if (metricReader) observeProcessMemory(metrics.getMeter(TRACE_SCOPE))
  installOutgoingFetchInstrumentation()
  started = true
}

function metricReaderFor(url: string): MetricReader {
  const exporter = new OTLPMetricExporter({ url, timeoutMillis: 2_000 })
  if (isPreviewDeployment(process.env))
    return new FlushOnDemandMetricReader(exporter)
  return new PeriodicExportingMetricReader({
    exporter,
    exportIntervalMillis: 60_000,
  })
}

const TRACE_SCOPE = "ctxpipe-backend"

function installOutgoingFetchInstrumentation(): void {
  if (outgoingFetchInstrumented) return
  outgoingFetchInstrumented = true
  const original = globalThis.fetch.bind(globalThis)
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    tracedOutgoingFetch(original, input, init)) as typeof fetch
}

/** Child span for outgoing fetch. Skips OTLP export URLs and parentless calls. */
export async function tracedOutgoingFetch(
  original: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const raw =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url
  if (isOtlpExportUrl(raw) || !trace.getActiveSpan())
    return original(input, init)
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return original(input, init)
  }
  const method = (
    init?.method ?? (input instanceof Request ? input.method : "GET")
  ).toUpperCase()
  const internal = internalOrigin(parsed)
  return trace.getTracer(TRACE_SCOPE).startActiveSpan(
    `HTTP ${method}`,
    {
      kind: SpanKind.CLIENT,
      attributes: {
        "http.request.method": method,
        "url.full": recordedUrl(raw, true),
        "url.path": recordedUrl(raw, false),
      },
    },
    async (span) => {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      )
      propagation.inject(
        internal ? baggageWithAttribution(context.active()) : context.active(),
        headers,
        {
          set(carrier, key, value) {
            if (key === "baggage" && !internal) return
            carrier.set(key, value)
          },
        },
      )
      try {
        // Bun 1.3 drops a streamed body from `new Request(request, init)`
        // (hono/proxy passes a Request), so override headers on fetch instead.
        const response = await original(input, { ...init, headers })
        span.setAttribute("http.response.status_code", response.status)
        if (response.status >= 500) {
          span.setStatus({ code: SpanStatusCode.ERROR })
        }
        return response
      } catch (error) {
        if (error instanceof Error) span.recordException(error)
        span.setStatus({ code: SpanStatusCode.ERROR })
        throw error
      } finally {
        span.end()
      }
    },
  )
}

function recordedUrl(value: string, absolute: boolean): string {
  try {
    const parsed = new URL(value)
    const path = redactSecretPath(parsed.pathname || "/")
    return absolute ? `${parsed.origin}${path}` : path
  } catch {
    return redactSecretPath(value.split("#")[0]?.split("?")[0] ?? value)
  }
}

function internalOrigin(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "railway.internal" ||
    host.endsWith(".railway.internal")
  ) {
    return true
  }
  const configured = process.env.CODESEARCH_URL
  if (!configured) return false
  return configured.split(",").some((entry) => {
    try {
      return new URL(entry.trim()).origin === url.origin
    } catch {
      return false
    }
  })
}

function isOtlpExportUrl(url: string): boolean {
  for (const endpoint of [
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
    process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT,
    process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT,
  ]) {
    const base = endpoint?.trim().replace(/\/$/, "")
    if (!base) continue
    if (
      url === base ||
      url.startsWith(`${base}/`) ||
      url.startsWith(`${base}?`)
    ) {
      return true
    }
  }
  return false
}

/** Flush the span processor and metric reader created by `initOtel`. */
export async function forceFlushOtel(): Promise<void> {
  if (!spanProcessor && !metricReader) return
  try {
    await Promise.all([spanProcessor?.forceFlush(), metricReader?.forceFlush()])
  } catch (error) {
    reportOtelExportFailure(error)
  }
}

/**
 * Shutdown the OTEL SDK. Call on process exit. The last export fails when
 * the collector is down; that is logged, never thrown: the callers run this
 * from a signal handler, where a rejection crashes the process (CTX-1705).
 */
export async function shutdownOtel(): Promise<void> {
  if (!sdk) return
  try {
    await sdk.shutdown()
  } catch (error) {
    reportOtelExportFailure(error)
  }
  sdk = undefined
  spanProcessor = undefined
  metricReader = undefined
  started = false
}
