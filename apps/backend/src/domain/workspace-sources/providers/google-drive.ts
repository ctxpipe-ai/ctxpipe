import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/**
 * The file types that ctxpipe reads (ADR-086). The Google Picker shows only
 * these types, and the backend refuses each other type.
 */
export const GOOGLE_DRIVE_MIME_TYPES = {
  document: "application/vnd.google-apps.document",
  presentation: "application/vnd.google-apps.presentation",
  spreadsheet: "application/vnd.google-apps.spreadsheet",
} as const

/**
 * The most files in one Google Drive source. Each file is two requests in
 * each sync, and a sync exports the files one after the other.
 */
export const GOOGLE_DRIVE_SOURCE_MAX_FILES = 100

/** A Drive file id. It is also a part of a path. */
export const googleDriveFileIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{10,128}$/, "Use a Google Drive file id")

export const googleDriveSourceScopeSchema = z
  .object({
    /**
     * The picked files. The title names the folder of the file in the
     * Workspace repository, so the folder stays when the file gets a new
     * name in Google Drive.
     */
    files: z
      .array(
        z
          .object({
            id: googleDriveFileIdSchema,
            title: z.string().trim().min(1).max(200),
          })
          .strict(),
      )
      .min(1, "Select at least one Google Drive file")
      .max(
        GOOGLE_DRIVE_SOURCE_MAX_FILES,
        `Select at most ${GOOGLE_DRIVE_SOURCE_MAX_FILES} Google Drive files`,
      )
      .refine(
        (files) => new Set(files.map((file) => file.id)).size === files.length,
        "List each Google Drive file one time",
      ),
  })
  .strict()

export type GoogleDriveSourceScope = z.infer<
  typeof googleDriveSourceScopeSchema
>

/** The Google Drive source scope: the files that a person picked. */
export const googleDriveSourceScope: SourceScopeDefinition<
  GoogleDriveSourceScope,
  "google-drive"
> = {
  connectionType: "google-drive",
  syncsContent: true,
  label: "Google Drive",
  schema: googleDriveSourceScopeSchema,
  summarize: ({ files }) =>
    `${files.length} Google Drive ${files.length === 1 ? "file" : "files"}`,
}
