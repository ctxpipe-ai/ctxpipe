import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/**
 * The most projects in one Sentry source. Each project adds up to six
 * requests to each sync (ADR-084).
 */
export const SENTRY_SOURCE_MAX_PROJECTS = 50

/**
 * A Sentry project slug, for example `web-app`. Sentry allows lower-case
 * letters, digits, `-`, and `_`, and refuses a slug with only digits. The
 * slug is also a path segment.
 */
const sentryProjectSlugSchema = z
  .string()
  .regex(
    /^(?!\d+$)[a-z0-9_-]{1,100}$/,
    "Use a Sentry project slug, for example web-app",
  )

export const sentrySourceScopeSchema = z
  .object({
    /** The projects whose error issues sync. */
    projects: z
      .array(sentryProjectSlugSchema)
      .min(1, "Select at least one Sentry project")
      .max(
        SENTRY_SOURCE_MAX_PROJECTS,
        `Select at most ${SENTRY_SOURCE_MAX_PROJECTS} Sentry projects`,
      )
      .refine(
        (slugs) => new Set(slugs).size === slugs.length,
        "List each project one time",
      ),
  })
  .strict()

export type SentrySourceScope = z.infer<typeof sentrySourceScopeSchema>

/** The Sentry source scope: a set of project slugs. */
export const sentrySourceScope: SourceScopeDefinition<
  SentrySourceScope,
  "sentry"
> = {
  connectionType: "sentry",
  syncsContent: true,
  label: "Sentry",
  schema: sentrySourceScopeSchema,
  summarize: ({ projects }) =>
    `${projects.length} Sentry project${projects.length === 1 ? "" : "s"}`,
}
