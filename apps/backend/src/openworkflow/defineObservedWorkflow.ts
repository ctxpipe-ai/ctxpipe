import {
  defineWorkflow as defineOpenWorkflow,
  type Workflow,
} from "openworkflow"
import { z } from "zod"

import {
  attachJobTelemetryForSchema,
  type JobTelemetry,
  jobTelemetrySchema,
  restoreJobTelemetry,
} from "../observability/jobTelemetry.js"
import { createLogger, withLogger } from "../observability/logger.js"
import { holdRun } from "./held-runs.js"

type JobInput<S extends z.ZodType> = z.output<S> & { telemetry?: JobTelemetry }
type JobRaw<S extends z.ZodType> = z.input<S> & { telemetry?: JobTelemetry }

type OpenSpec = Workflow<unknown, unknown, unknown>["spec"]
export type Step = Parameters<
  Workflow<unknown, unknown, unknown>["fn"]
>[0]["step"]

type ObservedSpec<S extends z.ZodType> = Pick<
  OpenSpec,
  "name" | "version" | "retryPolicy"
> & {
  schema: S
  /** False: the logs and spans of the run name no organization. */
  attributed?: (input: z.output<S>) => boolean
  /** Per-input fields for the workflow log. Each key keeps its name. */
  logFields?: (
    input: z.output<S>,
    run: { id: string },
  ) => Record<string, unknown>
}

function attachChildTelemetry(step: Step): void {
  const runWorkflow = step.runWorkflow
  step.runWorkflow = ((spec, input, options) =>
    runWorkflow.call(
      step,
      spec,
      attachJobTelemetryForSchema(spec.schema, input),
      options,
    )) as Step["runWorkflow"]
}

/** Accept enqueue telemetry beside any input schema without loosening it. */
function withTelemetry(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodObject)
    return schema.extend({ telemetry: jobTelemetrySchema.optional() })
  return z
    .looseObject({ telemetry: jobTelemetrySchema.optional() })
    .transform(({ telemetry, ...rest }, ctx) => {
      const parsed = schema.safeParse(rest)
      if (!parsed.success) {
        for (const issue of parsed.error.issues) ctx.addIssue({ ...issue })
        return z.NEVER
      }
      return telemetry ? { ...(parsed.data as object), telemetry } : parsed.data
    })
}

/**
 * The body gets the output of its own schema. The wrapper removes the
 * enqueue telemetry from the input and restores it in the context.
 */
type BodyContext<S extends z.ZodType> = Omit<
  Parameters<Workflow<JobInput<S>, unknown, unknown>["fn"]>[0],
  "input"
> & { input: z.output<S> }

export function defineWorkflow<S extends z.ZodType, Output>(
  spec: ObservedSpec<S>,
  fn: (ctx: BodyContext<S>) => Promise<Output>,
): Workflow<JobInput<S>, Output, JobRaw<S>> {
  const schema = withTelemetry(spec.schema)
  return defineOpenWorkflow<JobInput<S>, Output, JobRaw<S>>(
    {
      name: spec.name,
      version: spec.version,
      retryPolicy: spec.retryPolicy,
      schema: schema as Workflow<
        JobInput<S>,
        Output,
        JobRaw<S>
      >["spec"]["schema"],
    },
    (ctx) => {
      attachChildTelemetry(ctx.step)
      // Telemetry is enqueue-only: bodies re-parse `input` with their own
      // strict schema, which has no `telemetry` key.
      const { telemetry: _telemetry, ...input } = ctx.input
      // This wrapper gives each workflow body a logger. Thus `getLogger()`
      // does not throw in a body.
      // The supervisor logs the runs that a killed worker held.
      // The console can enqueue admin jobs directly. Only their validated
      // request and parameters can supply audit fields. Never attribute
      // those runs to a tenant or user named by the caller's telemetry.
      const attribution =
        spec.name.startsWith("admin.") ||
        spec.attributed?.(input as z.output<S>) === false
          ? undefined
          : ctx.input
      return holdRun(ctx.run.id, () =>
        restoreJobTelemetry(attribution, () =>
          withLogger(
            createLogger({
              workflow: spec.name,
              ...spec.logFields?.(input as z.output<S>, ctx.run),
            }),
            () => fn({ ...ctx, input: input as z.output<S> }),
          ),
        ),
      )
    },
  )
}
