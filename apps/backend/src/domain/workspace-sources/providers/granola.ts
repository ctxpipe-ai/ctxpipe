import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/**
 * The webhook events of Granola that change a mirrored file (ADR-092). The
 * setup lists them, and the webhook route skips each other event. Granola has
 * no event for a note that is removed, renamed, or moved.
 */
export const GRANOLA_WEBHOOK_EVENTS = [
  "note.generated",
  "note.edited",
  "note.access_granted",
] as const

/**
 * The most folders in one Granola source. Each folder adds list requests to
 * each sync, and Granola allows 5 requests a second for all the tools of a
 * workspace.
 */
export const GRANOLA_SOURCE_MAX_FOLDERS = 20

/** A Granola folder id. It is also a path segment. */
export const granolaFolderIdSchema = z
  .string()
  .regex(
    /^fol_[A-Za-z0-9]{14}$/,
    "Use a Granola folder id, for example fol_4y6LduVdwSKC27",
  )

export const granolaSourceScopeSchema = z
  .object({
    /**
     * The folders whose meeting summaries sync. There is no value for "all
     * folders": the selection is the privacy limit of the connector.
     */
    folders: z
      .array(granolaFolderIdSchema)
      .min(1, "Select at least one Granola folder")
      .max(
        GRANOLA_SOURCE_MAX_FOLDERS,
        `Select at most ${GRANOLA_SOURCE_MAX_FOLDERS} Granola folders`,
      )
      .refine(
        (ids) => new Set(ids).size === ids.length,
        "List each folder one time",
      ),
  })
  .strict()

export type GranolaSourceScope = z.infer<typeof granolaSourceScopeSchema>

/** The Granola source scope: a set of folder ids. */
export const granolaSourceScope: SourceScopeDefinition<
  GranolaSourceScope,
  "granola"
> = {
  connectionType: "granola",
  syncsContent: true,
  label: "Granola",
  schema: granolaSourceScopeSchema,
  summarize: ({ folders }) =>
    `${folders.length} Granola ${folders.length === 1 ? "folder" : "folders"}`,
}
