import { createHash } from "node:crypto"

import { z } from "zod"

import { assertNotInOrgDbContext } from "../../db/client.js"
import {
  claudeArtifactIdSchema,
  claudeOrganizationIdSchema,
} from "../../domain/workspace-sources/providers/claude.js"

/**
 * The client of the Compliance API of Anthropic (ADR-093). The key can read
 * each chat, file, project, and session of the customer. So this module has
 * exactly two reads, the list and the content of artifacts, and it must not
 * get a third one. No error holds text that Anthropic sent.
 *
 * https://platform.claude.com/docs/en/api/compliance/apps/code/artifacts
 */
const ARTIFACTS_URL =
  "https://api.anthropic.com/v1/compliance/apps/code/artifacts"

/** https://platform.claude.com/docs/en/api/versioning */
const API_VERSION = "2026-10-21"

/** The most list pages of one full read: 100,000 artifacts. */
const MAX_LIST_PAGES = 1_000

/**
 * The list pages of an interactive read, for the scope picker and the access
 * check: 2,000 artifacts, shared or not. A person waits for this read.
 */
export const CLAUDE_CATALOG_PAGES = 20

/** The largest download, the document limit of the API plus its page files. */
const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024

/**
 * Anthropic refuses the key: it is wrong or deleted (401, or a bare 404), or
 * it has no scope for artifacts (403). The scopes of a key cannot change, so
 * the fix is always a new key.
 */
export class ClaudeKeyError extends Error {
  constructor(readonly reason: "invalid" | "scope") {
    super(
      reason === "scope"
        ? "The Claude key does not have the scope read:compliance_user_data"
        : "Claude does not accept the key",
    )
    this.name = "ClaudeKeyError"
  }
}

/** The Compliance API is off for the organization, or the key is not for it. */
export class ClaudeApiOffError extends Error {
  constructor() {
    super("The Claude Compliance API refuses the list of artifacts")
    this.name = "ClaudeApiOffError"
  }
}

/** The API cannot give the content of this artifact, now and in a retry. */
export class ClaudeContentUnavailableError extends Error {
  constructor() {
    super("Claude cannot export the content of this artifact")
    this.name = "ClaudeContentUnavailableError"
  }
}

/** Claude has too many requests, and an interactive read does not wait. */
export class ClaudeRateLimitedError extends Error {
  constructor() {
    super("Claude has too many requests now")
    this.name = "ClaudeRateLimitedError"
  }
}

/**
 * One GET. A rate limit or an outage waits and sends the same request again.
 * An `interactive` read (an admin request) waits at most 5 seconds one time.
 */
async function claudeGet(
  apiKey: string,
  url: URL,
  interactive = false,
): Promise<Response> {
  assertNotInOrgDbContext()
  const maxRetries = interactive ? 1 : 5
  const maxWaitSeconds = interactive ? 5 : 120
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, {
      // The key must go only to this host: a redirect is an error.
      redirect: "error",
      signal: AbortSignal.timeout(interactive ? 15_000 : 120_000),
      headers: { "x-api-key": apiKey, "anthropic-version": API_VERSION },
    })
    const { status } = response
    if (response.ok) return response
    const retryable =
      status === 429 ||
      (status >= 500 && response.headers.get("x-should-retry") !== "false")
    if (!retryable) return response
    const retryAfter = Number(response.headers.get("retry-after"))
    const seconds = retryAfter > 0 ? retryAfter : Math.min(2 ** attempt, 60)
    await response.body?.cancel()
    if (attempt === maxRetries || seconds > maxWaitSeconds) {
      if (status === 429) throw new ClaudeRateLimitedError()
      throw new Error(`Claude answers with status ${status}`)
    }
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000))
  }
}

/** The body, at most `maxBytes`. The API sends no `Content-Length`. */
async function boundedBytes(
  response: Response,
  maxBytes: number,
): Promise<Buffer | null> {
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body?.getReader()
  for (;;) {
    const next = await reader?.read()
    if (!next || next.done) return Buffer.concat(chunks)
    size += next.value.byteLength
    if (size > maxBytes) {
      reader?.cancel().catch(() => {})
      return null
    }
    chunks.push(next.value)
  }
}

const time = z.iso.datetime({ offset: true }).nullish()

const artifactSchema = z.object({
  id: z.string(),
  artifact_type: z.string(),
  name: z.string().nullish(),
  organization_uuid: claudeOrganizationIdSchema,
  // It goes into a URL path, so it cannot start with a dot or hold a slash.
  published_version_id: z
    .string()
    .regex(/^[^\s./\\][^\s/\\]{0,199}$/)
    .nullish(),
  read_mode: z.string(),
  updated_at: time,
  versions: z.array(z.object({ id: z.string(), created_at: time })).nullish(),
})

const pageSchema = z.object({
  data: z.array(artifactSchema),
  next_page: z.string().nullish(),
})

/** An artifact that is shared with its whole organization. */
export type ClaudeArtifact = {
  id: string
  /** `code`, `claude_docs`, `claude_sheets`, `claude_slides`, … */
  type: string
  name: string | null
  organization: string
  /** The version that a colleague sees. Null for a Doc and a Sheet. */
  versionId: string | null
  /** When that version was published, or the last change of a Doc or a Sheet. */
  updatedAt: string | null
}

/** The artifact when its whole organization can read it, else nothing. */
function sharedArtifact(
  item: z.infer<typeof artifactSchema>,
): ClaudeArtifact[] {
  if (item.read_mode !== "org") return []
  const versionId = item.published_version_id ?? null
  const published = item.versions?.find(({ id }) => id === versionId)
  return [
    {
      id: claudeArtifactIdSchema.parse(item.id),
      type: item.artifact_type,
      name: item.name?.trim() || null,
      organization: item.organization_uuid,
      versionId,
      updatedAt: published?.created_at ?? item.updated_at ?? null,
    },
  ]
}

type ArtifactPage = {
  artifacts: ClaudeArtifact[]
  /** Each organization with an artifact on the page, shared or not. */
  organizations: string[]
  next: string | null
}

/**
 * One list page. Only an artifact with `read_mode` `org` leaves this
 * function: a private artifact, an artifact for named people, and a public
 * link give no name, no id, and no count. The email address of the owner is
 * not read.
 */
async function listPage(input: {
  apiKey: string
  /** Only artifacts of these organizations. Without it, each one of the key. */
  organizations?: readonly string[]
  page: string | null
  interactive?: boolean
}): Promise<ArtifactPage> {
  const url = new URL(ARTIFACTS_URL)
  url.searchParams.set("limit", "100")
  for (const id of input.organizations ?? [])
    url.searchParams.append("organization_ids[]", id)
  if (input.page) url.searchParams.set("page", input.page)
  const response = await claudeGet(input.apiKey, url, input.interactive)
  if (!response.ok) {
    await response.body?.cancel()
    // A key of another kind gets a bare 404.
    if (response.status === 401 || response.status === 404)
      throw new ClaudeKeyError("invalid")
    if (response.status === 403) throw new ClaudeKeyError("scope")
    // The first request has no cursor and no value that can be wrong.
    if (response.status === 400 && !input.page) throw new ClaudeApiOffError()
    throw new Error(`Claude answers with status ${response.status}`)
  }
  const body = await boundedBytes(response, MAX_DOWNLOAD_BYTES)
  // A parse error can quote the answer, so it does not leave this function.
  try {
    const page = pageSchema.parse(JSON.parse(body?.toString("utf8") ?? ""))
    return {
      organizations: [
        ...new Set(page.data.map((item) => item.organization_uuid)),
      ],
      next: page.next_page || null,
      artifacts: page.data.flatMap(sharedArtifact),
    }
  } catch {
    throw new Error("Claude sent a list that ctxpipe cannot read")
  }
}

/** The shared artifacts of one list page, and the cursor to read it again. */
type ListedPage = { cursor: string | null; artifacts: ClaudeArtifact[] }

export type ClaudeArtifactList = {
  pages: ListedPage[]
  /** Each organization that has an artifact, shared or not. */
  organizations: Set<string>
  /** False when the read stopped at `interactivePages`. */
  complete: boolean
}

/**
 * The list of artifacts, page by page. A page can be empty while more pages
 * follow, so only a missing cursor ends the read. A cursor that comes back is
 * an error, not a loop. A full read that does not come to its end is an
 * error too: a missing artifact is a deleted file.
 */
export async function listClaudeArtifacts(input: {
  apiKey: string
  organizations?: readonly string[]
  /** An interactive read stops after these pages, and is not `complete`. */
  interactivePages?: number
}): Promise<ClaudeArtifactList> {
  const { interactivePages } = input
  const list: ClaudeArtifactList = {
    pages: [],
    organizations: new Set(),
    complete: false,
  }
  const cursors = new Set<string>()
  let cursor: string | null = null
  for (let count = 0; ; count += 1) {
    if (count === interactivePages) return list
    if (count === MAX_LIST_PAGES)
      throw new Error("The Claude artifact list has too many pages")
    const page: ArtifactPage = await listPage({
      apiKey: input.apiKey,
      organizations: input.organizations,
      page: cursor,
      interactive: interactivePages !== undefined,
    })
    list.pages.push({ cursor, artifacts: page.artifacts })
    for (const id of page.organizations) list.organizations.add(id)
    if (!page.next) return { ...list, complete: true }
    if (cursors.has(page.next))
      throw new Error("Claude gave the same page cursor two times")
    cursors.add(page.next)
    cursor = page.next
  }
}

/** Read one list page again, for the sharing state of its artifacts now. */
export async function relistClaudeArtifacts(input: {
  apiKey: string
  organizations: readonly string[]
  cursor: string | null
}): Promise<ClaudeArtifact[]> {
  return (await listPage({ ...input, page: input.cursor })).artifacts
}

/** The content of an artifact as the API sends it. */
export type ClaudeContent = {
  /** The media type in lowercase, without parameters. */
  mime: string
  bytes: Buffer
}

/**
 * The content of an artifact, or null when it is gone. For a Doc and a Sheet
 * it is the current content; for each other kind it is the version that a
 * colleague sees.
 */
export async function downloadClaudeArtifact(
  apiKey: string,
  artifact: Pick<ClaudeArtifact, "id" | "versionId">,
): Promise<ClaudeContent | null> {
  const id = encodeURIComponent(artifact.id)
  const url = new URL(
    artifact.versionId === null
      ? `${ARTIFACTS_URL}/${id}/content`
      : `${ARTIFACTS_URL}/${id}/versions/${encodeURIComponent(artifact.versionId)}`,
  )
  url.searchParams.set("multi_file_format", "zip")
  const response = await claudeGet(apiKey, url)
  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 401) throw new ClaudeKeyError("invalid")
    if (response.status === 403) throw new ClaudeKeyError("scope")
    if (response.status === 404) return null
    if (response.status === 422) throw new ClaudeContentUnavailableError()
    throw new Error(`Claude answers with status ${response.status}`)
  }
  const bytes = await boundedBytes(response, MAX_DOWNLOAD_BYTES)
  if (!bytes) throw new ClaudeContentUnavailableError()
  const md5 = response.headers.get("content-md5")
  if (md5 && md5 !== createHash("md5").update(bytes).digest("base64"))
    throw new Error("The download from Claude is not complete")
  return {
    mime:
      response.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() ?? "",
    bytes,
  }
}
