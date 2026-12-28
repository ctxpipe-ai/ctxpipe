import { initLogger } from "evlog"
import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { parseEnv } from "../../config/env.js"
import { gitBlobSha } from "../../domain/workspace-sources/stamp-sources.js"
import { SOURCE_ITEM_MAX_TRIES } from "../../domain/workspace-sources/sync-items.js"
import {
  syncConnectionSources,
  type WorkspaceSliceWrite,
} from "../../domain/workspace-sources/sync.js"
import { encryptConnectionSecret } from "../../lib/connection-secrets.js"
import {
  getGranolaConnectionConfig,
  markGranolaConnectionRevoked,
} from "../../models/granola-connector.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { createLogger, withLogger } from "../../observability/logger.js"
import {
  GRANOLA_FOLDER,
  GRANOLA_OTHER_FOLDER,
  GRANOLA_PRIVATE_TEXT,
  GRANOLA_SUBFOLDER,
  granolaApiFolder,
  granolaApiListedNote,
  granolaApiNote,
  granolaNoteId,
  withoutGranolaPace,
} from "../../test/granola-fixture.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { granolaSourceAdapter } from "./workspace-source-adapter.js"

type Row = Record<string, unknown>
const ROOT = `granola/folders/${GRANOLA_FOLDER}/`
const OTHER_ROOT = `granola/folders/${GRANOLA_OTHER_FOLDER}/`

/** A note of the workspace: the fields of the list, and its folders. */
type Note = { row: Row; folders: string[] }
const note = (n: number, overrides: Row = {}, folders = [GRANOLA_FOLDER]) => ({
  row: {
    id: granolaNoteId(n),
    title: `Meeting ${n}`,
    created_at: "2026-10-20T15:30:00Z",
    updated_at: "2026-10-20T16:45:00Z",
    ...overrides,
  },
  folders,
})
const pathOf = (n: number, root = ROOT, day = "2026-10-20") =>
  `${root}${day}-meeting-${n}--${granolaNoteId(n)}.md`

/** The Granola workspace that msw serves. */
const granola = {
  folders: [] as Row[],
  notes: [] as Note[],
  /** An answer for a path that starts with this text, in place of the data. */
  failures: new Map<string, () => Response>(),
  /** Each request: `<path>`, and `:<folder>` for a list. */
  requests: [] as string[],
  /** Runs before the answer for one note. */
  onNote: () => {},
}

const server = setupServer(
  http.get("https://public-api.granola.ai/v1/*", ({ request }) => {
    const url = new URL(request.url)
    const folderId = url.searchParams.get("folder_id")
    const key = folderId ? `${url.pathname}:${folderId}` : url.pathname
    granola.requests.push(key)
    for (const [prefix, answer] of granola.failures)
      if (key.startsWith(prefix)) return answer()
    const page = (rows: string, list: unknown[]) => {
      const start = Number(url.searchParams.get("cursor") ?? 0)
      const end = start + Number(url.searchParams.get("page_size"))
      const hasMore = end < list.length
      return HttpResponse.json({
        [rows]: list.slice(start, end),
        hasMore,
        cursor: hasMore ? String(end) : null,
      })
    }
    if (url.pathname === "/v1/folders") return page("folders", granola.folders)
    if (url.pathname === "/v1/notes") {
      const after = Date.parse(url.searchParams.get("created_after") ?? "")
      return page(
        "notes",
        granola.notes
          .filter(({ folders }) => folders.includes(folderId ?? ""))
          .map(({ row }) => granolaApiListedNote(row))
          .filter((row) => Date.parse(String(row.created_at)) > after),
      )
    }
    granola.onNote()
    const found = granola.notes.find(({ row }) =>
      url.pathname.endsWith(String(row.id)),
    )
    if (!found) return HttpResponse.json({ code: "x" }, { status: 404 })
    return HttpResponse.json(
      granolaApiNote({
        ...found.row,
        folder_membership: found.folders.map((id) => granolaApiFolder({ id })),
      }),
    )
  }),
)
const status = (code: number) => () =>
  HttpResponse.json({ code: "ERROR" }, { status: code })

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
let env: ReturnType<typeof parseEnv>
let count = 0

const addConnection = () =>
  seed.addConnection("granola", {
    workspaceName: "Acme",
    apiKeyEnc: encryptConnectionSecret("key-1", env),
    status: "installed",
  })

async function addSource(connectionId: string, folders = [GRANOLA_FOLDER]) {
  const slug = `granola-${(count += 1)}`
  const workspaceId = await seed.addWorkspace(slug)
  await replaceWorkspaceSourceRows({
    orgId: seed.orgId,
    workspaceId,
    revision: "a".repeat(40),
    rows: [
      {
        sourceKey: slug,
        provider: "granola",
        connectionId,
        scope: { folders },
        status: "ok",
        statusDetail: null,
      },
    ],
  })
  return workspaceId
}

type Files = ReadonlyMap<string, string>

/**
 * Sync, and give what each Workspace gets. `files` are the files in git, of
 * all Workspaces or for each Workspace id.
 */
async function sync(
  connectionId: string,
  files: Files | ReadonlyMap<string, Files> = new Map(),
) {
  granola.requests.length = 0
  const writes = new Map<string, WorkspaceSliceWrite>()
  const logger = createLogger({ test: "granola-sources" })
  await withLogger(logger, () =>
    syncConnectionSources({
      orgId: seed.orgId,
      connectionId,
      env,
      adapter: granolaSourceAdapter,
      readExisting: async (workspaceId) => {
        const own = files.get(workspaceId)
        const tree = typeof own === "object" ? own : files
        return [...tree].flatMap(([path, content]) =>
          typeof content === "string"
            ? [{ path, sha: gitBlobSha(content) }]
            : [],
        )
      },
      write: async (write) => {
        writes.set(write.workspaceId, write)
      },
    }),
  )
  logger.emit()
  return writes
}

/** The files of a Workspace after a sync. */
async function synced(
  connectionId: string,
  workspaceId: string,
  files: Files = new Map(),
) {
  const write = (await sync(connectionId, files)).get(workspaceId)
  const next = new Map(files)
  for (const path of write?.deletePaths ?? []) next.delete(path)
  for (const file of write?.files ?? []) next.set(file.path, file.content)
  return next
}

const names = (files: Files) => [...files.keys()].sort()
const noteReads = () =>
  granola.requests.filter((path) => path.startsWith("/v1/notes/")).length
const health = (connectionId: string) =>
  getGranolaConnectionConfig(seed.orgId, connectionId)
const sourceStatus = (connectionId: string) =>
  granolaSourceAdapter.syncStatus?.({
    orgId: seed.orgId,
    connectionId,
    scope: { folders: [GRANOLA_FOLDER] },
  })
const checkAccess = (connectionId: string, folders = [GRANOLA_FOLDER]) =>
  granolaSourceAdapter.checkAccess?.({
    orgId: seed.orgId,
    connectionId,
    scope: { folders },
    env,
  })

describe("Granola source adapter (Postgres + msw)", () => {
  beforeAll(async () => {
    server.listen({ onUnhandledFrame: "error" })
    seed = await seedSourcesOrg("wsrc_granola")
    env = parseEnv(process.env)
  })
  beforeEach(() => {
    withoutGranolaPace()
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-11-01T12:00:00Z"),
    })
    granola.folders = [
      granolaApiFolder(),
      granolaApiFolder({
        id: GRANOLA_SUBFOLDER,
        name: "Weekly",
        parent_folder_id: GRANOLA_FOLDER,
      }),
      granolaApiFolder({ id: GRANOLA_OTHER_FOLDER, name: "Hiring" }),
    ]
    granola.notes = [note(1), note(2), note(3, {}, [GRANOLA_OTHER_FOLDER])]
    granola.failures.clear()
    granola.onNote = () => {}
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })
  afterAll(async () => {
    server.close()
    await seed.cleanup()
  })

  it("gives each Workspace the notes of its folders, and no other folder", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    const both = await addSource(connection, [
      GRANOLA_FOLDER,
      GRANOLA_OTHER_FOLDER,
    ])

    const writes = await sync(connection)

    const paths = (id: string) =>
      writes
        .get(id)
        ?.files.map((file) => file.path)
        .sort()
    expect(paths(one)).toEqual([pathOf(1), pathOf(2)])
    expect(paths(both)).toEqual(
      [pathOf(1), pathOf(2), pathOf(3, OTHER_ROOT)].sort(),
    )
    // One list for each folder, and one read for each note.
    expect([...granola.requests].sort()).toEqual([
      "/v1/folders",
      `/v1/notes/${granolaNoteId(1)}`,
      `/v1/notes/${granolaNoteId(2)}`,
      `/v1/notes/${granolaNoteId(3)}`,
      `/v1/notes:${GRANOLA_FOLDER}`,
      `/v1/notes:${GRANOLA_OTHER_FOLDER}`,
    ])
  })

  it("does not read a folder that nobody selected", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    const files = await synced(connection, one)
    expect(names(files)).toEqual([pathOf(1), pathOf(2)])
    expect(granola.requests.join()).not.toMatch(
      new RegExp(`${GRANOLA_OTHER_FOLDER}|${granolaNoteId(3)}`),
    )
  })

  it("leaves no private note, transcript, or email in a file, a log, or the row", async () => {
    const logged: unknown[] = []
    initLogger({
      env: { service: "ctxpipe-backend", environment: "test" },
      pretty: false,
      drain: (ctx) => {
        logged.push(ctx.event)
      },
    })
    const connection = await addConnection()
    const one = await addSource(connection)
    // The second note has a wrong shape, so the sync writes a log.
    granola.failures.set(`/v1/notes/${granolaNoteId(2)}`, () =>
      HttpResponse.json(
        granolaApiNote({ attendees: `${GRANOLA_PRIVATE_TEXT} attendees` }),
      ),
    )

    const files = await synced(connection, one)

    expect(names(files)).toEqual([pathOf(1)])
    expect(files.get(pathOf(1))).toContain("Retry a checkout **three** times")
    expect(JSON.stringify(logged)).toContain("Granola note read failed")
    const output = JSON.stringify([
      [...files],
      logged,
      await health(connection),
    ])
    expect(output).not.toContain(GRANOLA_PRIVATE_TEXT)
    expect(output).not.toMatch(/@example\.com|zoom\.us|key-1/)
  })

  it("reads only the notes that changed", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    const files = await synced(connection, one)

    expect((await sync(connection, files)).has(one)).toBe(false)
    expect(noteReads()).toBe(0)

    granola.notes[0] = note(1, { updated_at: "2026-10-25T10:00:00Z" })
    const after = await synced(connection, one, files)
    expect(noteReads()).toBe(1)
    expect(after.get(pathOf(1))).toContain("2026-10-25T10:00:00.000Z")

    // A person changed or deleted a copy in git: Granola wins.
    const edited = new Map(after).set(pathOf(1), "changed")
    edited.delete(pathOf(2))
    expect(await synced(connection, one, edited)).toEqual(after)
    expect(noteReads()).toBe(2)
  })

  it("moves the file of a renamed note", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    const files = await synced(connection, one)
    granola.notes[0] = note(1, { title: "Budget" })
    expect(names(await synced(connection, one, files))).toEqual(
      [pathOf(2), `${ROOT}2026-10-20-budget--${granolaNoteId(1)}.md`].sort(),
    )
  })

  it("writes a new title that gives the same file name", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    const files = await synced(connection, one)
    granola.notes[0] = note(1, { title: "MEETING 1" })
    const after = await synced(connection, one, files)
    expect(names(after)).toEqual(names(files))
    expect(after.get(pathOf(1))).toContain("# MEETING 1")
    expect(noteReads()).toBe(1)
  })

  it("reads a note in two folders one time", async () => {
    const connection = await addConnection()
    const one = await addSource(connection, [
      GRANOLA_FOLDER,
      GRANOLA_OTHER_FOLDER,
    ])
    granola.notes = [note(1, {}, [GRANOLA_FOLDER, GRANOLA_OTHER_FOLDER])]
    expect(names(await synced(connection, one))).toEqual(
      [pathOf(1), pathOf(1, OTHER_ROOT)].sort(),
    )
    expect(noteReads()).toBe(1)
  })

  it("copies a note only when it has a summary", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    granola.notes = [note(1, { summary_markdown: null, summary_text: " " })]
    expect((await synced(connection, one)).size).toBe(0)
    // The summary comes later, with the same update time.
    granola.notes = [note(1)]
    expect(names(await synced(connection, one))).toEqual([pathOf(1)])
  })

  it("writes the new name of a renamed folder", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    const files = await synced(connection, one)
    granola.folders[0] = granolaApiFolder({ name: "Decisions" })
    const after = await synced(connection, one, files)
    expect(names(after)).toEqual(names(files))
    expect(after.get(pathOf(2))).toContain("- Folder: Decisions")
  })

  it("deletes a note that left the folder, was deleted, or is in the trash", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    granola.notes.push(note(4), note(5))
    const files = await synced(connection, one)
    expect(files.size).toBe(4)

    granola.notes = [
      note(1),
      note(2, {}, [GRANOLA_OTHER_FOLDER]),
      note(4, { deleted_at: "2026-10-30T00:00:00Z" }),
    ]
    expect(names(await synced(connection, one, files))).toEqual([pathOf(1)])
  })

  it("does not copy a note that leaves the folder after the list", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    granola.onNote = () => {
      granola.notes[0] = note(1, {}, [GRANOLA_OTHER_FOLDER])
      granola.notes.splice(1, 1)
    }
    expect((await synced(connection, one)).size).toBe(0)
  })

  it("copies the notes of a subfolder with its parent", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    granola.notes = [note(1, {}, [GRANOLA_SUBFOLDER, GRANOLA_FOLDER])]
    expect(names(await synced(connection, one))).toEqual([pathOf(1)])
  })

  it("starts with 90 days, and keeps an older copy while its note stays", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    // 2026-08-03 is 90 days before the first sync.
    granola.notes = [
      note(1, { created_at: "2026-08-02T23:59:59Z" }),
      note(2, { created_at: "2026-08-03T00:00:00Z" }),
    ]
    const files = await synced(connection, one)
    const kept = pathOf(2, ROOT, "2026-08-03")
    expect(names(files)).toEqual([kept])

    vi.setSystemTime(new Date("2027-03-01T00:00:00Z"))
    expect((await sync(connection, files)).has(one)).toBe(false)

    granola.notes.pop()
    expect((await synced(connection, one, files)).size).toBe(0)
  })

  it("starts each Workspace with its own 90 days", async () => {
    const connection = await addConnection()
    const old = await addSource(connection)
    const files = await synced(connection, old)
    vi.setSystemTime(new Date("2027-03-01T00:00:00Z"))
    const recent = pathOf(4, ROOT, "2027-02-20")
    granola.notes.push(note(4, { created_at: "2027-02-20T00:00:00Z" }))
    const later = await synced(connection, old, files)
    expect(names(later)).toEqual([pathOf(1), pathOf(2), recent].sort())

    const young = await addSource(connection)
    const trees = new Map<string, Files>([
      [old, later],
      [young, new Map()],
    ])
    const writes = await sync(connection, trees)
    expect(writes.has(old)).toBe(true)
    expect(writes.get(old)?.deletePaths).toEqual([])
    expect(writes.get(young)?.files.map(({ path }) => path)).toEqual([recent])
    // The old notes are current where they are wanted: no read again.
    expect(noteReads()).toBe(1)

    // An edit of an old note reaches only the Workspace that has it.
    trees.set(young, new Map([[recent, String(later.get(recent))]]))
    expect((await sync(connection, trees)).size).toBe(0)
    expect(noteReads()).toBe(0)
    granola.notes[0] = note(1, { updated_at: "2027-02-25T00:00:00Z" })
    const edited = await sync(connection, trees)
    expect([...edited.keys()]).toEqual([old])
    expect(edited.get(old)?.files.map(({ path }) => path)).toEqual([pathOf(1)])
  })

  it("syncs with a file in the folder that ctxpipe did not write", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    // Its name does not move the start of the first sync.
    granola.notes.push(note(4, { created_at: "2026-01-10T00:00:00Z" }))
    const files = await synced(
      connection,
      one,
      new Map([
        [`${ROOT}9999-99-99-x.md`, "x"],
        [`${ROOT}2026-01-01-x.md`, "x"],
        [`${ROOT}2026-01-01-x--${granolaNoteId(99)}.md`, "x"],
      ]),
    )
    expect(names(files)).toEqual([pathOf(1), pathOf(2)])
  })

  it("reads at most 1,500 notes in one sync, and keeps each note of a folder", async () => {
    const connection = await addConnection()
    const one = await addSource(connection, [
      GRANOLA_FOLDER,
      GRANOLA_OTHER_FOLDER,
    ])
    const many = (first: number, folder: string) =>
      Array.from({ length: 1_010 }, (_, index) =>
        note(
          first + index,
          {
            created_at: new Date(
              Date.UTC(2026, 8, 1) + index * 60_000,
            ).toISOString(),
          },
          [folder],
        ),
      )
    granola.notes = [
      ...many(1, GRANOLA_FOLDER),
      ...many(5_001, GRANOLA_OTHER_FOLDER),
    ]

    const files = await synced(connection, one)
    expect(noteReads()).toBe(1_500)
    expect(files.size).toBe(1_500)
    expect(await health(connection)).toMatchObject({
      status: "installed",
      syncProblem: "waiting",
    })
    // The source still works, so it shows no problem.
    expect(await sourceStatus(connection)).toBeNull()

    const after = await synced(connection, one, files)
    expect(noteReads()).toBe(520)
    expect(after.size).toBe(2_020)
    expect((await health(connection))?.syncProblem).toBeNull()
  })

  it("keeps the start of each folder when its notes wait for the next day", async () => {
    const connection = await addConnection()
    const one = await addSource(connection, [
      GRANOLA_FOLDER,
      GRANOLA_OTHER_FOLDER,
    ])
    // 2026-08-03 is the first day of the first sync, not of the next one.
    const firstDay = { created_at: "2026-08-03T10:00:00Z" }
    granola.notes = [
      ...Array.from({ length: 1_600 }, (_, index) => note(index + 1)),
      ...[2_001, 2_002].map((n) => note(n, firstDay)),
      ...[3_001, 3_002].map((n) => note(n, firstDay, [GRANOLA_OTHER_FOLDER])),
      note(3_003, { ...firstDay, summary_markdown: null, summary_text: "" }, [
        GRANOLA_OTHER_FOLDER,
      ]),
    ]
    const files = await synced(connection, one)
    expect(noteReads()).toBe(1_500)
    expect(files.size).toBe(1_500)

    vi.setSystemTime(new Date("2026-11-04T12:00:00Z"))
    expect((await synced(connection, one, files)).size).toBe(1_604)
    expect((await health(connection))?.syncProblem).toBeNull()
  })

  it("does not let notes with no summary use the reads of the other notes", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    granola.notes = Array.from({ length: 120 }, (_, index) =>
      note(index + 1, { summary_markdown: null, summary_text: null }),
    )
    expect((await synced(connection, one)).size).toBe(0)
    expect(noteReads()).toBe(120)
    expect((await health(connection))?.syncProblem).toBeNull()

    granola.notes.push(note(500))
    expect(names(await synced(connection, one))).toEqual([pathOf(500)])
    expect(noteReads()).toBe(101)
  })

  it("goes on after a rate limit in the middle of a sync", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    let limited = false
    granola.failures.set(`/v1/notes/${granolaNoteId(2)}`, () => {
      if (!limited) {
        limited = true
        return HttpResponse.json(
          { code: "RATE_LIMITED" },
          { status: 429, headers: { "retry-after": "0.01" } },
        )
      }
      granola.failures.clear()
      return HttpResponse.json(granolaApiNote(note(2).row))
    })
    expect((await synced(connection, one)).size).toBe(2)
    expect((await health(connection))?.syncProblem).toBeNull()
  })

  it.each([
    "/v1/folders",
    `/v1/notes:${GRANOLA_FOLDER}`,
    `/v1/notes:${GRANOLA_OTHER_FOLDER}`,
  ])("fails the sync and deletes nothing when %s fails", async (path) => {
    const connection = await addConnection()
    const one = await addSource(connection, [
      GRANOLA_FOLDER,
      GRANOLA_OTHER_FOLDER,
    ])
    const files = await synced(connection, one)
    granola.notes = []
    granola.failures.set(path, status(500))
    await expect(sync(connection, files)).rejects.toThrow("failed (500)")
  })

  it("fails the sync when a list does not come to its end", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    const files = await synced(connection, one)
    granola.failures.set(`/v1/notes:${GRANOLA_FOLDER}`, () =>
      HttpResponse.json({ notes: [], hasMore: true, cursor: "same" }),
    )
    await expect(sync(connection, files)).rejects.toThrow("no new page cursor")
  })

  it("keeps the last copy of a note that it cannot read, also after a rename", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    const files = await synced(connection, one)
    granola.notes[0] = note(1, { title: "Budget" })
    granola.failures.set("/v1/notes/", status(500))
    expect((await sync(connection, files)).has(one)).toBe(false)
    expect((await health(connection))?.syncProblem).toBe("waiting")

    granola.failures.clear()
    expect(names(await synced(connection, one, files))).toContain(
      `${ROOT}2026-10-20-budget--${granolaNoteId(1)}.md`,
    )
    // The note that did not change kept its hash.
    expect(noteReads()).toBe(1)
  })

  it("stops after five failures in a row", async () => {
    const connection = await addConnection()
    await addSource(connection)
    granola.notes = Array.from({ length: 20 }, (_, index) => note(index + 1))
    granola.failures.set("/v1/notes/", status(500))
    await sync(connection)
    expect(noteReads()).toBe(5)
  })

  it.each([
    ["a list", "/v1/notes:"],
    ["a note", "/v1/notes/"],
  ])(
    "keeps the files and says why when Granola refuses %s with 403",
    async (_name, path) => {
      const connection = await addConnection()
      const one = await addSource(connection)
      const files = await synced(connection, one)
      granola.notes = [1, 2].map((n) =>
        note(n, { updated_at: "2026-10-25T10:00:00Z" }),
      )
      granola.failures.set(path, status(403))

      if (path === "/v1/notes:")
        await expect(sync(connection, files)).rejects.toThrow("failed (403)")
      else expect((await sync(connection, files)).has(one)).toBe(false)
      expect(noteReads()).toBeLessThanOrEqual(1)
      expect(await health(connection)).toMatchObject({
        status: "installed",
        syncProblem: "access",
      })
      expect(await sourceStatus(connection)).toEqual({
        status: "out_of_access",
        detail: expect.stringContaining("IP allowlist"),
      })

      granola.failures.clear()
      await sync(connection, files)
      expect(await sourceStatus(connection)).toBeNull()
    },
  )

  it("writes nothing for an empty folder", async () => {
    const connection = await addConnection()
    const one = await addSource(connection)
    granola.notes = []
    expect((await sync(connection)).has(one)).toBe(false)
    expect(await sourceStatus(connection)).toBeNull()
  })

  it("keeps the files of a folder that is gone, names it, and syncs the other folders", async () => {
    const connection = await addConnection()
    const one = await addSource(connection, [
      GRANOLA_FOLDER,
      GRANOLA_OTHER_FOLDER,
    ])
    const files = await synced(connection, one)
    const all = granola.folders
    granola.folders = all.slice(2)
    for (let cycle = 1; cycle <= SOURCE_ITEM_MAX_TRIES; cycle += 1) {
      vi.setSystemTime(new Date(Date.UTC(2026, 10, 2, cycle * 2)))
      expect(await sourceStatus(connection)).toBeNull()
      expect((await sync(connection, files)).has(one)).toBe(false)
    }
    expect(await sourceStatus(connection)).toEqual({
      status: "out_of_access",
      detail: expect.stringContaining(`cannot read folder ${GRANOLA_FOLDER}`),
    })

    // The source still syncs: a note that left the other folder goes away.
    granola.notes.pop()
    expect(names(await synced(connection, one, files))).toEqual([
      pathOf(1),
      pathOf(2),
    ])
    const [row] = await listWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId: one,
    })
    expect(row?.status).toBe("ok")

    granola.folders = all
    await sync(connection, files)
    expect(await sourceStatus(connection)).toBeNull()
  })

  it.each([
    [403, "access"],
    [500, undefined],
  ])(
    "does not stop the other sources when the check of a source gets %i",
    async (code, problem) => {
      const connection = await addConnection()
      granola.failures.set("/v1/folders", status(code))
      expect(await checkAccess(connection)).toBeNull()
      expect((await health(connection))?.syncProblem ?? undefined).toBe(problem)
    },
  )

  it("names a folder that the key cannot read when the source is checked", async () => {
    const connection = await addConnection()
    expect(await checkAccess(connection)).toBeNull()
    const lost = expect.stringContaining(
      "cannot read folder fol_ZZZZZZZZZZZZZZ",
    )
    expect(await checkAccess(connection, ["fol_ZZZZZZZZZZZZZZ"])).toEqual(lost)
    // The source goes on with the folder that the key can read.
    expect(
      await checkAccess(connection, [GRANOLA_FOLDER, "fol_ZZZZZZZZZZZZZZ"]),
    ).toEqual({ okDetail: lost })
  })

  it.each([
    ["a list", "/v1/notes:"],
    ["a note", "/v1/notes/"],
  ])(
    "keeps every file and asks for a reconnect when the key is refused for %s",
    async (_name, path) => {
      const connection = await addConnection()
      const one = await addSource(connection)
      const files = await synced(connection, one)
      granola.notes = [note(1, { updated_at: "2026-10-25T10:00:00Z" })]
      granola.failures.set(path, status(401))

      if (path === "/v1/notes:")
        await expect(sync(connection, files)).rejects.toThrow("failed (401)")
      else expect((await sync(connection, files)).has(one)).toBe(false)

      expect((await health(connection))?.status).toBe("revoked")
      expect(await sourceStatus(connection)).toEqual({
        status: "out_of_access",
        detail: expect.stringContaining("Reconnect Granola"),
      })
      // The check does not store the state, so a reconnect heals the source.
      expect(await checkAccess(connection)).toBeNull()
      await sync(connection)
      expect(granola.requests).toEqual([])
    },
  )

  it("does not revoke a key that a reconnect replaced during the sync", async () => {
    const connection = await addConnection()
    await markGranolaConnectionRevoked({
      orgId: seed.orgId,
      connectionId: connection,
      apiKeyEnc: encryptConnectionSecret("key-old", env),
    })
    expect((await health(connection))?.status).toBe("installed")
  })

  it("does not read the connection of another organization", async () => {
    const connection = await addConnection()
    expect(
      await getGranolaConnectionConfig("org_another", connection),
    ).toBeUndefined()
  })
})
