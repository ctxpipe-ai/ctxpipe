import { z } from "zod"

import { assertNotInOrgDbContext } from "../../db/client.js"
import { granolaFolderIdSchema } from "../../domain/workspace-sources/providers/granola.js"
import { readBoundedJson } from "../connectors/bounded-json.js"
import type { GranolaListedNote, GranolaNote } from "./converter.js"

/** An answer of Granola that is not a success. It holds no answer text. */
export class GranolaStatusError extends Error {
  constructor(
    /** The path with no id in it. */
    path: string,
    readonly status: number,
  ) {
    super(`Granola ${path} failed (${status})`)
    this.name = "GranolaStatusError"
  }
}

/** Granola does not accept the API key any more: the fix is a reconnect. */
export class GranolaUnauthorizedError extends GranolaStatusError {
  constructor(path: string) {
    super(path, 401)
    this.name = "GranolaUnauthorizedError"
  }
}

/** The end of the last turn of each API key in this process. */
const lastTurn = new Map<string, Promise<unknown>>()

/**
 * Wait until a request can start. The requests of one key start 200 ms apart,
 * because Granola takes 5 a second. Each caller takes its turn before it waits,
 * so two syncs share the pace.
 */
async function waitForTurn(apiKey: string): Promise<void> {
  const turn = lastTurn.get(apiKey) ?? Promise.resolve()
  const end = turn.then(
    () => new Promise((resolve) => setTimeout(resolve, 200)),
  )
  lastTurn.set(apiKey, end)
  void end.then(() => {
    if (lastTurn.get(apiKey) === end) lastTurn.delete(apiKey)
  })
  await turn
}

/**
 * One GET request. On a rate limit, wait and send the same request again, so
 * that the sync still succeeds. The requests have a pace, but other
 * clients of the workspace use the same limit. An `interactive` request (an admin waits for
 * it) retries one time and waits at most 5 seconds. No error holds a value of
 * the answer: an answer can hold the text of a meeting.
 */
async function granolaGet<T extends z.ZodTypeAny>(
  apiKey: string,
  request: {
    path: string
    /** The path for an error, with no id in it. Default: `path`. */
    name?: string
    query?: Record<string, string>
    interactive?: boolean
  },
  schema: T,
): Promise<z.infer<T>> {
  assertNotInOrgDbContext()
  const name = request.name ?? request.path
  const maxRetries = request.interactive ? 1 : 8
  const maxWaitSeconds = request.interactive ? 5 : 60
  const url = new URL(request.path, "https://public-api.granola.ai")
  for (const [key, value] of Object.entries(request.query ?? {}))
    url.searchParams.set(key, value)
  await waitForTurn(apiKey)
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(30_000),
      // The API key must go only to this host: a redirect is an error.
      redirect: "error",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${apiKey}`,
      },
    })
    if (response.ok) {
      const body = await readBoundedJson(response, 8 * 1024 * 1024).catch(
        (error: unknown) => {
          // The message of a parser error quotes the answer.
          if (error instanceof SyntaxError)
            throw new Error(`Granola ${name} gave no valid JSON`)
          throw error
        },
      )
      const parsed = schema.safeParse(body)
      if (parsed.success) return parsed.data
      const fields = new Set(
        parsed.error.issues.map((issue) =>
          issue.path.filter((key) => typeof key === "string").join("."),
        ),
      )
      throw new Error(
        `ctxpipe cannot read the Granola ${name} answer: ${[...fields].slice(0, 5).join(", ")}`,
      )
    }
    await response.body?.cancel()
    if (response.status === 401) throw new GranolaUnauthorizedError(name)
    if (response.status !== 429 || attempt >= maxRetries)
      throw new GranolaStatusError(name, response.status)
    const retryAfter = Number(response.headers.get("retry-after"))
    const seconds = retryAfter > 0 ? retryAfter : Math.min(2 ** attempt, 30)
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(seconds, maxWaitSeconds) * 1000),
    )
  }
}

/**
 * Read a list to its end. The read fails when it cannot be sure that it saw
 * the end: a page cap, a missing cursor, or a cursor that comes back. A caller
 * must not take a partial list for a full one, because a missing note is a
 * delete.
 */
async function readList<T extends z.ZodTypeAny>(
  apiKey: string,
  request: {
    path: string
    query?: Record<string, string>
    /** The key of the rows in the answer. */
    rows: "notes" | "folders"
    maxPages: number
    interactive?: boolean
  },
  row: T,
): Promise<Array<z.infer<T>>> {
  const page = z.object({
    rows: z.array(row),
    hasMore: z.boolean(),
    cursor: z.string().nullish(),
  })
  const schema = z.preprocess((answer) => {
    const { [request.rows]: rows, ...paging } = Object(answer)
    return { ...paging, rows }
  }, page)
  const all: Array<z.infer<T>> = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let count = 0; count < request.maxPages; count += 1) {
    const answer = await granolaGet(
      apiKey,
      {
        path: request.path,
        interactive: request.interactive,
        query: {
          ...request.query,
          page_size: "30",
          ...(cursor ? { cursor } : {}),
        },
      },
      schema,
    )
    all.push(...(answer.rows as Array<z.infer<T>>))
    if (!answer.hasMore) return all
    if (!answer.cursor || seen.has(answer.cursor))
      throw new Error(`Granola ${request.path} gave no new page cursor`)
    cursor = answer.cursor
    seen.add(cursor)
  }
  throw new Error(
    `Granola ${request.path} has more than ${request.maxPages} pages`,
  )
}

export type GranolaFolder = {
  id: string
  name: string
  /** Null for a top-level folder. Granola has one level of subfolders. */
  parentId: string | null
}

/** The folders that the API key can read, in alphabetical order. */
export async function listGranolaFolders(
  apiKey: string,
  options: { interactive?: boolean } = {},
): Promise<GranolaFolder[]> {
  return readList(
    apiKey,
    { path: "/v1/folders", rows: "folders", maxPages: 200, ...options },
    z
      .object({
        id: granolaFolderIdSchema,
        name: z.string(),
        parent_folder_id: z.string().nullable(),
      })
      .transform((folder) => ({
        id: folder.id,
        name: folder.name,
        parentId: folder.parent_folder_id,
      })),
  )
}

/** A time that goes into a file and its name: no other text may pass. */
const time = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/,
  )
  .transform((value) => new Date(value).toISOString())

const listedNote = z.object({
  // The id is a part of the file name.
  id: z.string().regex(/^not_[A-Za-z0-9]{14}$/),
  title: z.string().nullable(),
  created_at: time,
  updated_at: time,
  deleted_at: z.string().nullish(),
})

const toListedNote = (note: z.infer<typeof listedNote>): GranolaListedNote => ({
  id: note.id,
  title: note.title,
  createdAt: note.created_at,
  updatedAt: note.updated_at,
})

/**
 * The notes of a folder and its subfolders since `since`. Some keys also get
 * the notes in the trash: these are left out.
 */
export async function listGranolaFolderNotes(input: {
  apiKey: string
  folderId: string
  since: Date
}): Promise<GranolaListedNote[]> {
  const notes = await readList(
    input.apiKey,
    {
      path: "/v1/notes",
      rows: "notes",
      // Only a stop for a list with no end: 60,000 notes.
      maxPages: 2_000,
      query: {
        folder_id: input.folderId,
        created_after: input.since.toISOString(),
      },
    },
    listedNote,
  )
  // A note that comes on two pages is one note.
  return [
    ...new Map(
      notes
        .filter((note) => !note.deleted_at)
        .map((note) => [note.id, toListedNote(note)]),
    ).values(),
  ]
}

/**
 * One note, or null when the key cannot read it any more. Granola gives the
 * private notes with each answer to the key of their owner. This schema names
 * only the fields of the mirror, so the private notes, a transcript, the
 * calendar event, and the email addresses end here.
 */
export async function getGranolaNote(
  apiKey: string,
  noteId: string,
): Promise<GranolaNote | null> {
  try {
    const note = await granolaGet(
      apiKey,
      { path: `/v1/notes/${noteId}`, name: "/v1/notes/{id}" },
      listedNote.extend({
        web_url: z.string().nullish(),
        attendees: z.array(z.object({ name: z.string().nullish() })),
        folder_membership: z.array(z.object({ id: z.string() })),
        summary_text: z.string().nullish(),
        summary_markdown: z.string().nullish(),
        links: z
          .array(z.object({ url: z.string(), label: z.string() }))
          .nullish(),
      }),
    )
    if (note.deleted_at) return null
    return {
      ...toListedNote(note),
      url: note.web_url ?? null,
      attendees: note.attendees.flatMap(({ name }) => name ?? []),
      folderIds: note.folder_membership.map(({ id }) => id),
      summary: note.summary_markdown || note.summary_text || "",
      links: note.links ?? [],
    }
  } catch (error) {
    if (error instanceof GranolaStatusError && error.status === 404) return null
    throw error
  }
}
