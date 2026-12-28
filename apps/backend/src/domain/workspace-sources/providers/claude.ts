import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/** The most artifacts that one source can name (ADR-093). */
export const CLAUDE_SOURCE_MAX_ARTIFACTS = 50

/** An artifact id, for example `cart_01HXYZ`. It is also a path segment. */
export const claudeArtifactIdSchema = z
  .string()
  .regex(
    /^cart_[A-Za-z0-9]{1,64}$/,
    "Use a Claude artifact id, for example cart_01HXYZ",
  )

/** The UUID of a Claude organization. It is also a path segment. */
export const claudeOrganizationIdSchema = z
  .string()
  .regex(
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/,
    "Use the UUID of a Claude organization, in lowercase",
  )

export const claudeSourceScopeSchema = z
  .object({
    /**
     * The organization whose artifacts sync. A key can cover more than one,
     * so each source names its organization.
     */
    organization: claudeOrganizationIdSchema,
    /** Without this list, each artifact shared with the organization syncs. */
    artifacts: z
      .array(claudeArtifactIdSchema)
      .min(1, "Select at least one artifact, or leave out the list")
      .max(
        CLAUDE_SOURCE_MAX_ARTIFACTS,
        `Select at most ${CLAUDE_SOURCE_MAX_ARTIFACTS} artifacts`,
      )
      .refine(
        (ids) => new Set(ids).size === ids.length,
        "List each artifact one time",
      )
      .optional(),
  })
  .strict()

export type ClaudeSourceScope = z.infer<typeof claudeSourceScopeSchema>

/** The Claude source scope: the shared artifacts of one organization. */
export const claudeSourceScope: SourceScopeDefinition<
  ClaudeSourceScope,
  "claude"
> = {
  connectionType: "claude",
  syncsContent: true,
  label: "Claude artifacts",
  schema: claudeSourceScopeSchema,
  summarize: ({ artifacts }) =>
    artifacts
      ? `${artifacts.length} artifact${artifacts.length === 1 ? "" : "s"}`
      : "All artifacts shared with the organization",
}
