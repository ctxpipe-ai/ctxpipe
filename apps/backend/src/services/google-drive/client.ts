import { z } from "zod"

import { assertNotInOrgDbContext } from "../../db/client.js"
import { GOOGLE_DRIVE_MIME_TYPES } from "../../domain/workspace-sources/providers/google-drive.js"
import { readBoundedJson, readBoundedText } from "../connectors/bounded-json.js"

const API_URL = "https://www.googleapis.com/drive/v3"

/**
 * Google exports at most 10 MB. The limit here is higher, so that Google
 * decides, and it still bounds the memory of the worker.
 */
const EXPORT_MAX_BYTES = 16 * 1024 * 1024

/** The access token does not work: it ended, or the access was taken away. */
export class GoogleDriveUnauthorizedError extends Error {
  constructor() {
    super("Google refused the access token")
    this.name = "GoogleDriveUnauthorizedError"
  }
}

/** The message holds no text from Google, because it can name a file. */
export class GoogleDriveApiError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
  ) {
    super(`The Google Drive request failed (${status} ${reason})`)
    this.name = "GoogleDriveApiError"
  }

  get isRateLimit(): boolean {
    return (
      this.status === 429 ||
      (this.status === 403 &&
        ["rateLimitExceeded", "userRateLimitExceeded"].includes(this.reason))
    )
  }
}

/**
 * The 403 reasons that name one file. Another reason, for example a Drive API
 * that is not enabled, is a problem of the whole connection.
 */
const NO_FILE_ACCESS_REASONS = new Set([
  "appNotAuthorizedToFile",
  "insufficientFilePermissions",
  "domainPolicy",
])

const errorAnswerSchema = z.object({
  error: z.object({
    errors: z.array(z.object({ reason: z.string().max(100) })).min(1),
  }),
})

async function apiErrorOf(response: Response): Promise<GoogleDriveApiError> {
  const body = await readBoundedJson(response, 64 * 1024).catch(() => null)
  const parsed = errorAnswerSchema.safeParse(body)
  return new GoogleDriveApiError(
    response.status,
    parsed.data?.error.errors[0]?.reason ?? "unknown",
  )
}

/**
 * One GET request. A rate limit and a server error get the same request
 * again, with the waits that Google asks for: 2^n seconds and a random part
 * (https://developers.google.com/workspace/drive/api/guides/limits). A person
 * who waits for the answer (`interactive`) gets one more try.
 */
async function driveGet(
  accessToken: string,
  path: string,
  query: Record<string, string>,
  options: { interactive?: boolean } = {},
): Promise<Response> {
  assertNotInOrgDbContext()
  const maxRetries = options.interactive ? 1 : 5
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(
      `${API_URL}${path}?${new URLSearchParams(query)}`,
      {
        headers: { authorization: `Bearer ${accessToken}` },
        // A redirect must not take the token to another host.
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      },
    )
    if (response.ok) return response
    if (response.status === 401) throw new GoogleDriveUnauthorizedError()
    const error = await apiErrorOf(response)
    const canRetry = error.isRateLimit || error.status >= 500
    if (!canRetry || attempt >= maxRetries) throw error
    await new Promise((resolve) =>
      setTimeout(resolve, 2 ** attempt * 1000 + Math.random() * 1000),
    )
  }
}

/** The Google account of the token. It accepts the `drive.file` scope. */
export async function getGoogleDriveAccount(
  accessToken: string,
): Promise<{ id: string; name: string | null }> {
  const response = await driveGet(
    accessToken,
    "/about",
    { fields: "user(permissionId,displayName)" },
    { interactive: true },
  )
  const { user } = z
    .object({
      user: z.object({
        permissionId: z.string().min(1),
        displayName: z.string().nullish(),
      }),
    })
    .parse(await readBoundedJson(response, 64 * 1024))
  return { id: user.permissionId, name: user.displayName ?? null }
}

const fileSchema = z.object({
  id: z.string(),
  name: z.string(),
  mimeType: z.enum(GOOGLE_DRIVE_MIME_TYPES),
  createdTime: z.string(),
  modifiedTime: z.string(),
  /** Google gives no owner for a file in a shared drive. */
  owners: z.array(z.object({ displayName: z.string().nullish() })).optional(),
})
export type GoogleDriveFile = z.infer<typeof fileSchema>

/** A file, or why ctxpipe cannot read it. */
export async function getGoogleDriveFile(
  accessToken: string,
  id: string,
  options?: { interactive: true },
): Promise<GoogleDriveFile | { missing: string }> {
  let body: unknown
  try {
    const response = await driveGet(
      accessToken,
      `/files/${encodeURIComponent(id)}`,
      {
        fields:
          "id,name,mimeType,createdTime,modifiedTime,trashed,owners(displayName),capabilities(canDownload)",
        supportsAllDrives: "true",
      },
      options,
    )
    body = await readBoundedJson(response, 256 * 1024)
  } catch (error) {
    if (
      error instanceof GoogleDriveApiError &&
      (error.status === 404 || NO_FILE_ACCESS_REASONS.has(error.reason))
    )
      return {
        missing:
          "ctxpipe cannot read it: it is deleted, or it is not shared with ctxpipe any more",
      }
    throw error
  }
  const state = z
    .object({
      trashed: z.boolean().optional(),
      mimeType: z.string(),
      capabilities: z.object({ canDownload: z.boolean() }).optional(),
    })
    .parse(body)
  if (state.trashed) return { missing: "it is in the trash of Google Drive" }
  if (state.capabilities?.canDownload === false)
    return { missing: "its owner does not allow downloads" }
  const file = fileSchema.safeParse(body)
  if (file.success) return file.data
  if (!z.enum(GOOGLE_DRIVE_MIME_TYPES).safeParse(state.mimeType).success)
    return {
      missing:
        "ctxpipe reads only Google Docs, Google Slides and Google Sheets",
    }
  throw file.error
}

const EXPORT_TYPES = {
  [GOOGLE_DRIVE_MIME_TYPES.document]: ["text/markdown", "text/plain"],
  [GOOGLE_DRIVE_MIME_TYPES.presentation]: ["text/plain"],
  [GOOGLE_DRIVE_MIME_TYPES.spreadsheet]: ["text/csv"],
} as const satisfies Record<GoogleDriveFile["mimeType"], readonly string[]>

/**
 * The text of a file, or null when it is larger than the export limit of
 * Google (10 MB). The images of a document are inside its Markdown, so a
 * document that is too large gets a second try as plain text.
 */
export async function exportGoogleDriveFile(
  accessToken: string,
  file: Pick<GoogleDriveFile, "id" | "mimeType">,
): Promise<string | null> {
  for (const mimeType of EXPORT_TYPES[file.mimeType]) {
    try {
      const response = await driveGet(
        accessToken,
        `/files/${encodeURIComponent(file.id)}/export`,
        { mimeType },
      )
      return await readBoundedText(response, EXPORT_MAX_BYTES)
    } catch (error) {
      // Google does not document this reason, only the limit itself.
      if (
        error instanceof GoogleDriveApiError &&
        error.reason === "exportSizeLimitExceeded"
      )
        continue
      throw error
    }
  }
  return null
}
