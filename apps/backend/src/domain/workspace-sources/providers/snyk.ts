import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/**
 * The Snyk regions that a connection can use (ADR-096), from
 * https://docs.snyk.io/snyk-data-and-governance/regional-hosting-and-data-residency.
 * The region selects the host that gets the token, so it comes only from this
 * list.
 */
export const SNYK_REGIONS = {
  "SNYK-US-01": {
    apiUrl: "https://api.snyk.io",
    appUrl: "https://app.snyk.io",
  },
  "SNYK-US-02": {
    apiUrl: "https://api.us.snyk.io",
    appUrl: "https://app.us.snyk.io",
  },
  "SNYK-EU-01": {
    apiUrl: "https://api.eu.snyk.io",
    appUrl: "https://app.eu.snyk.io",
  },
  "SNYK-AU-01": {
    apiUrl: "https://api.au.snyk.io",
    appUrl: "https://app.au.snyk.io",
  },
} as const

export type SnykRegion = keyof typeof SNYK_REGIONS

export const snykRegionSchema = z.enum(
  Object.keys(SNYK_REGIONS) as [SnykRegion, ...SnykRegion[]],
)

/**
 * The most projects in one Snyk source. Each project adds up to two requests
 * to each sync, and more only when it has more than 100 ignored issues. Snyk
 * limits the requests of one token in each minute.
 */
export const SNYK_SOURCE_MAX_PROJECTS = 100

const snykIdSchema = z.guid("Use an id from Snyk").toLowerCase()

export const snykSourceScopeSchema = z
  .object({
    /** The projects whose accepted risks sync. */
    projects: z
      .array(
        z
          .object({
            id: snykIdSchema,
            /** The id of the Snyk organization that has the project. */
            organization: snykIdSchema,
            /** The name when a person selected it. Only people read it. */
            name: z.string().trim().min(1).max(500),
          })
          .strict(),
      )
      .min(1, "Select at least one Snyk project")
      .max(
        SNYK_SOURCE_MAX_PROJECTS,
        `Select at most ${SNYK_SOURCE_MAX_PROJECTS} Snyk projects`,
      )
      .refine(
        (projects) =>
          new Set(projects.map(({ id }) => id)).size === projects.length,
        "List each project one time",
      ),
  })
  .strict()

export type SnykSourceScope = z.infer<typeof snykSourceScopeSchema>

/** The Snyk source scope: a set of projects. */
export const snykSourceScope: SourceScopeDefinition<SnykSourceScope, "snyk"> = {
  connectionType: "snyk",
  syncsContent: true,
  label: "Snyk",
  schema: snykSourceScopeSchema,
  summarize: ({ projects }) =>
    `${projects.length} Snyk project${projects.length === 1 ? "" : "s"}`,
}
