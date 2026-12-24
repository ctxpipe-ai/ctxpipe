import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  ParentBasedSampler,
  type Sampler,
  SamplingDecision,
  TraceIdRatioBasedSampler,
} from "@opentelemetry/sdk-trace-base"

/**
 * The sampler that `OTEL_TRACES_SAMPLER` names, or one that samples each span.
 * The SDK reads the same variables, but gives no access to its sampler. Its
 * default follows the `traceparent` header of the client; ours does not.
 */
function exportSampler(): Sampler {
  const name = process.env.OTEL_TRACES_SAMPLER?.trim() || "always_on"
  const ratio = Number(process.env.OTEL_TRACES_SAMPLER_ARG?.trim() || 1)
  const root = name.endsWith("always_off")
    ? new AlwaysOffSampler()
    : name.endsWith("traceidratio")
      ? new TraceIdRatioBasedSampler(ratio >= 0 && ratio <= 1 ? ratio : 1)
      : new AlwaysOnSampler()
  return name.startsWith("parentbased_")
    ? new ParentBasedSampler({ root })
    : root
}

/**
 * Records each span, and exports only the spans that the operator's sampler
 * takes. The model costs come from the spans, so neither a sampler nor the
 * `traceparent` header of a client can hide a cost. The export processors
 * skip a span that is recorded but not sampled.
 */
export function recordAllSampler(): Sampler {
  const sampler = exportSampler()
  return {
    shouldSample(...args) {
      const result = sampler.shouldSample(...args)
      return result.decision === SamplingDecision.NOT_RECORD
        ? { ...result, decision: SamplingDecision.RECORD }
        : result
    },
    toString: () => `RecordAll{${sampler.toString()}}`,
  }
}
