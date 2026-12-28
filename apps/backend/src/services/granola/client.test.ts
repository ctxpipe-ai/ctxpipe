import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import {
  GRANOLA_FOLDER,
  GRANOLA_PRIVATE_TEXT,
  granolaApiFolder,
  granolaApiListedNote,
  granolaApiNote,
  granolaNoteId,
  withoutGranolaPace,
} from "../../test/granola-fixture.js"
import {
  getGranolaNote,
  GranolaStatusError,
  GranolaUnauthorizedError,
  listGranolaFolderNotes,
  listGranolaFolders,
} from "./client.js"

const apiKey = "grn_test_key"
const requests: URL[] = []

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  server.resetHandlers()
  requests.length = 0
})
afterAll(() => server.close())

/** Serve one answer for each request of `path`; the last one repeats. */
function serve(path: string, ...answers: Array<() => Response>) {
  let index = 0
  server.use(
    http.get(`https://public-api.granola.ai${path}`, ({ request }) => {
      requests.push(new URL(request.url))
      expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`)
      const answer = answers[Math.min(index, answers.length - 1)]
      index += 1
      return answer?.() ?? HttpResponse.error()
    }),
  )
}
const json = (body: object) => () => HttpResponse.json(body)
const failure =
  (status: number, headers: Record<string, string> = {}) =>
  () =>
    HttpResponse.json(
      { code: "ERROR", message: `${GRANOLA_PRIVATE_TEXT} error` },
      { status, headers },
    )
const notes = (rows: object[], cursor: string | null = null) =>
  json({ notes: rows, hasMore: cursor !== null, cursor })
const list = () =>
  listGranolaFolderNotes({
    apiKey,
    folderId: GRANOLA_FOLDER,
    since: new Date("2026-08-01T00:00:00Z"),
  })
const messageOf = async (read: Promise<unknown>) =>
  read.then(
    () => "no error",
    (error: Error) => error.message,
  )

describe("lists", () => {
  it("reads the notes of a folder page by page, one request for each page", async () => {
    serve(
      "/v1/notes",
      notes([granolaApiListedNote()], "page-2"),
      // The first note comes again when the list moved between the reads.
      notes([
        granolaApiListedNote(),
        granolaApiListedNote({ id: granolaNoteId(2), title: null }),
      ]),
    )
    expect(await list()).toEqual([
      {
        id: granolaNoteId(1),
        title: "Checkout retry review",
        createdAt: "2026-10-20T15:30:00.000Z",
        updatedAt: "2026-10-20T16:45:00.000Z",
      },
      expect.objectContaining({ id: granolaNoteId(2), title: null }),
    ])
    expect(requests.map((url) => Object.fromEntries(url.searchParams))).toEqual(
      [
        {
          folder_id: GRANOLA_FOLDER,
          created_after: "2026-08-01T00:00:00.000Z",
          page_size: "30",
        },
        expect.objectContaining({
          folder_id: GRANOLA_FOLDER,
          cursor: "page-2",
        }),
      ],
    )
  })

  it("leaves out a note in the trash", async () => {
    serve(
      "/v1/notes",
      notes([granolaApiListedNote({ deleted_at: "2026-10-21T00:00:00Z" })]),
    )
    expect(await list()).toEqual([])
  })

  it("gives the folders with their parents", async () => {
    serve(
      "/v1/folders",
      json({ folders: [granolaApiFolder()], hasMore: false, cursor: null }),
    )
    expect(await listGranolaFolders(apiKey)).toEqual([
      { id: GRANOLA_FOLDER, name: "Product decisions", parentId: null },
    ])
  })

  it.each([
    [
      "a cursor that comes back",
      [notes([], "again"), notes([], "again")],
      "gave no new page cursor",
    ],
    [
      "more pages with no cursor",
      [json({ notes: [], hasMore: true, cursor: null })],
      "gave no new page cursor",
    ],
    ["no paging data", [json({ notes: [] })], "hasMore"],
    ["a failed second page", [notes([], "next"), failure(500)], "failed (500)"],
  ])(
    "fails on %s: a partial list is not a list",
    async (_name, answers, text) => {
      serve("/v1/notes", ...answers)
      await expect(list()).rejects.toThrow(text)
    },
  )

  it("starts at most 5 requests a second", async () => {
    serve("/v1/notes", notes([], "a"), notes([], "b"), notes([]))
    const started = performance.now()
    await list()
    expect(requests).toHaveLength(3)
    expect(performance.now() - started).toBeGreaterThan(390)

    // Two lists at the same time share the pace.
    const both = performance.now()
    await Promise.all([list(), list(), list()])
    expect(performance.now() - both).toBeGreaterThan(390)
  })

  it("stops at the page cap", async () => {
    withoutGranolaPace()
    let page = 0
    serve("/v1/notes", () => notes([], `page-${(page += 1)}`)())
    await expect(list()).rejects.toThrow("more than 2000 pages")
    expect(requests).toHaveLength(2_000)
  })
})

describe("rate limits", () => {
  it("waits and sends the same request again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    serve(
      "/v1/notes",
      failure(429),
      failure(429, { "retry-after": "7" }),
      notes([granolaApiListedNote()]),
    )
    const read = list()
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.waitFor(() => expect(requests).toHaveLength(2))
    await vi.advanceTimersByTimeAsync(6_000)
    expect(requests).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await read).toHaveLength(1)
    expect(new Set(requests.map(String)).size).toBe(1)
  })

  it("does not let an admin wait long", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    serve("/v1/folders", failure(429, { "retry-after": "60" }))
    const read = messageOf(listGranolaFolders(apiKey, { interactive: true }))
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await read).toBe("Granola /v1/folders failed (429)")
    expect(requests).toHaveLength(2)
  })
})

describe("getGranolaNote", () => {
  const path = `/v1/notes/${granolaNoteId(1)}`
  const read = () => getGranolaNote(apiKey, granolaNoteId(1))

  it("drops the private notes, the transcript, the calendar and the emails", async () => {
    serve(path, json(granolaApiNote()))
    const note = await read()
    expect(note).toEqual({
      id: granolaNoteId(1),
      title: "Checkout retry review",
      createdAt: "2026-10-20T15:30:00.000Z",
      updatedAt: "2026-10-20T16:45:00.000Z",
      url: "https://notes.granola.ai/d/f3e45e0f-24cc-480b-9a6c-8b1f5e3d7a2c",
      attendees: ["Oat Benson", "raisin@example.com", "Raisin Patel"],
      folderIds: [GRANOLA_FOLDER],
      summary: expect.stringContaining("### Decisions"),
      links: expect.any(Array),
    })
    expect(JSON.stringify(note)).not.toContain(GRANOLA_PRIVATE_TEXT)
    // ctxpipe never asks for the transcript.
    expect(requests.map((url) => url.search)).toEqual([""])
  })

  it("takes the plain text when the note has no Markdown", async () => {
    serve(path, json(granolaApiNote({ summary_markdown: null })))
    expect((await read())?.summary).toBe("We retry a checkout three times.")
  })

  it.each([
    ["a note that the key cannot read", failure(404)],
    [
      "a note in the trash",
      json(granolaApiNote({ deleted_at: "2026-10-21T00:00:00Z" })),
    ],
  ])("gives null for %s", async (_name, answer) => {
    serve(path, answer)
    expect(await read()).toBeNull()
  })

  it.each([
    ["a refused key", failure(401), "Granola /v1/notes/{id} failed (401)"],
    ["a refused plan", failure(403), "Granola /v1/notes/{id} failed (403)"],
    [
      "a wrong shape",
      json(
        granolaApiNote({
          attendees: `${GRANOLA_PRIVATE_TEXT} attendees`,
          created_at: `${GRANOLA_PRIVATE_TEXT} time`,
        }),
      ),
      "ctxpipe cannot read the Granola /v1/notes/{id} answer: created_at, attendees",
    ],
    [
      "no JSON",
      () => new HttpResponse(`${GRANOLA_PRIVATE_TEXT} {`),
      "Granola /v1/notes/{id} gave no valid JSON",
    ],
  ])("puts no answer text in the error of %s", async (_name, answer, text) => {
    serve(path, answer)
    expect(await messageOf(read())).toBe(text)
  })

  it("tells a refused key from the other failures", async () => {
    serve(path, failure(401), failure(403))
    await expect(read()).rejects.toBeInstanceOf(GranolaUnauthorizedError)
    await expect(read()).rejects.not.toBeInstanceOf(GranolaUnauthorizedError)
    expect(new GranolaStatusError("/x", 403).status).toBe(403)
  })

  it("does not follow a redirect with the key", async () => {
    serve(
      path,
      () =>
        new HttpResponse(null, {
          status: 302,
          headers: { location: "https://example.com/" },
        }),
    )
    await expect(read()).rejects.toThrow()
    expect(requests).toHaveLength(1)
  })
})
