import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/**
 * The most pipelines in one Buildkite source. Each pipeline adds two
 * requests to each sync, and Buildkite limits the REST API requests of one
 * organization in each minute.
 */
export const BUILDKITE_SOURCE_MAX_PIPELINES = 50

/**
 * A Buildkite pipeline slug, for example `web-app`. The slug is also a path
 * segment, so it holds only lower-case letters, digits, `-`, and `_`.
 */
const buildkitePipelineSlugSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,99}$/,
    "Use a Buildkite pipeline slug, for example web-app",
  )

export const buildkiteSourceScopeSchema = z
  .object({
    /** The pipelines whose latest builds sync. */
    pipelines: z
      .array(buildkitePipelineSlugSchema)
      .min(1, "Select at least one Buildkite pipeline")
      .max(
        BUILDKITE_SOURCE_MAX_PIPELINES,
        `Select at most ${BUILDKITE_SOURCE_MAX_PIPELINES} Buildkite pipelines`,
      )
      .refine(
        (slugs) => new Set(slugs).size === slugs.length,
        "List each pipeline one time",
      ),
  })
  .strict()

export type BuildkiteSourceScope = z.infer<typeof buildkiteSourceScopeSchema>

/** The Buildkite source scope: a set of pipeline slugs. */
export const buildkiteSourceScope: SourceScopeDefinition<
  BuildkiteSourceScope,
  "buildkite"
> = {
  connectionType: "buildkite",
  syncsContent: true,
  label: "Buildkite",
  schema: buildkiteSourceScopeSchema,
  summarize: ({ pipelines }) =>
    `${pipelines.length} Buildkite pipeline${pipelines.length === 1 ? "" : "s"}`,
}
