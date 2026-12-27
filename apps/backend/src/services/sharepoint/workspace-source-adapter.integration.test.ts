import { http } from "msw"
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
import type { SharePointSourceScope } from "../../domain/workspace-sources/providers/sharepoint.js"
import { SOURCE_ITEM_MAX_TRIES } from "../../domain/workspace-sources/sync-items.js"
import {
  syncConnectionSources,
  type WorkspaceSliceWrite,
} from "../../domain/workspace-sources/sync.js"
import { encryptConnectionSecret } from "../../lib/connection-secrets.js"
import {
  getMicrosoftConnection,
  saveMicrosoftConnection,
} from "../../models/microsoft-connector.js"
import { replaceWorkspaceSourceRows } from "../../models/workspace-sources.js"
import { createLogger, withLogger } from "../../observability/logger.js"
import {
  fakeSharePoint,
  fixture,
  HANDBOOK,
  imagePart,
  LIBRARY,
  png,
  POLICIES,
  SP_CLIENT_ID,
  SP_PERSON,
  SP_TENANT,
  textPart,
} from "../../test/sharepoint.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { gitBlobSha } from "../connectors/assets.js"
import { sharePointLibraryRoot, sharePointPagesRoot } from "./converter.js"
import { sharePointSourceAdapter } from "./workspace-source-adapter.js"

let fake = fakeSharePoint()
const server = setupServer()
let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
let env: ReturnType<typeof parseEnv>

const handbook = { id: HANDBOOK, name: "Handbook" }
const documents = { id: LIBRARY, name: "Documents" }
const PAGES = sharePointPagesRoot(handbook)
const DOCS = sharePointLibraryRoot(handbook, documents)
const both: SharePointSourceScope = {
  sites: [{ ...handbook, pages: true, libraries: [documents] }],
}
const onlyPages: SharePointSourceScope = {
  sites: [{ ...handbook, pages: true, libraries: [] }],
}
const onlyDocuments: SharePointSourceScope = {
  sites: [{ ...handbook, pages: false, libraries: [documents] }],
}

const pageId = (n: number) =>
  `55555555-2222-4333-8444-${String(n).padStart(12, "0")}`
const pagePath = (n: number, title = `page-${n}`) =>
  `${PAGES}${title}--${pageId(n)}/index.md`
const addPage = (
  n: number,
  over: Partial<Parameters<typeof fake.state.pages.set>[1]> = {},
) =>
  fake.state.pages.set(pageId(n), {
    title: `Page ${n}`,
    changed: `2026-11-0${n}T08:00:00Z`,
    webparts: [textPart(`<p>Text ${n}</p>`)],
    ...over,
  })
const fileId = (n: number) => `01FILE${String(n).padStart(6, "0")}`
const docPath = (n: number, stem = `file-${n}`) =>
  `${DOCS}${stem}--${fileId(n)}.md`
const addFile = (
  n: number,
  over: Partial<Parameters<typeof fake.state.files.set>[1]> = {},
) =>
  fake.state.files.set(fileId(n), {
    name: `File ${n}.txt`,
    bytes: Buffer.from(`Text ${n}`),
    ...over,
  })

/** A connection, one Workspace, and the files of the Workspace. */
async function setUp(slug: string, scope: SharePointSourceScope) {
  const connectionId = await seed.addConnection("sharepoint", {
    tenantId: SP_TENANT,
    accountId: SP_PERSON,
    accountName: "Robin Lee",
    accessTokenEnc: encryptConnectionSecret("secret-access-1", env),
    refreshTokenEnc: encryptConnectionSecret("secret-refresh-1", env),
    accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
    status: "installed",
  })
  const workspaceId = await seed.addWorkspace(slug)
  await replaceWorkspaceSourceRows({
    orgId: seed.orgId,
    workspaceId,
    revision: "a".repeat(40),
    rows: [
      {
        sourceKey: slug,
        provider: "sharepoint",
        connectionId,
        scope,
        status: "ok",
        statusDetail: null,
      },
    ],
  })
  const repository = new Map<string, Buffer>()
  const connection = async () => {
    const found = await getMicrosoftConnection(
      { type: "sharepoint", orgId: seed.orgId, connectionId },
      env,
    )
    if (!found) throw new Error("no connection")
    return found
  }
  return {
    connectionId,
    repository,
    connection,
    text: (path: string) => repository.get(path)?.toString("utf8"),
    paths: () => [...repository.keys()].sort(),
    access: () =>
      sharePointSourceAdapter.checkAccess?.({
        orgId: seed.orgId,
        connectionId,
        scope,
        env,
      }),
    status: () =>
      sharePointSourceAdapter.syncStatus?.({
        orgId: seed.orgId,
        connectionId,
        scope,
      }),
    /** One sync. It commits as the writer does, or the commit fails. */
    async sync(options: { commitFails?: boolean } = {}) {
      fake.state.requests.length = 0
      const writes: WorkspaceSliceWrite[] = []
      await withLogger(createLogger({ test: "sharepoint-sources" }), () =>
        syncConnectionSources({
          orgId: seed.orgId,
          connectionId,
          env,
          adapter: sharePointSourceAdapter,
          readExisting: async () =>
            [...repository].map(([path, content]) => ({
              path,
              sha: gitBlobSha(content),
              ...(path.endsWith(".md") && { bytes: content.byteLength }),
            })),
          write: async (write) => {
            writes.push(write)
          },
        }),
      )
      const [write] = writes
      if (write && !options.commitFails) {
        for (const path of write.deletePaths ?? []) repository.delete(path)
        for (const file of write.files)
          repository.set(
            file.path,
            Buffer.from(
              file.content,
              file.encoding === "base64" ? "base64" : "utf8",
            ),
          )
      }
      return write
    },
  }
}

/** Syncs on different days. Two tries in one hour count as one. */
async function syncUntilLost(sync: () => Promise<unknown>) {
  vi.useFakeTimers({ toFake: ["Date"] })
  for (let day = 1; day <= SOURCE_ITEM_MAX_TRIES; day += 1) {
    vi.setSystemTime(new Date(Date.UTC(2099, 0, day)))
    await sync()
  }
}
const requests = (pattern: RegExp) =>
  fake.state.requests.filter((line) => pattern.test(line))
const downloads = () => requests(/items\/01FILE[^/]+\/content/)
const pageReads = () => requests(/pages\/5/)

describe("SharePoint source adapter (Postgres + msw)", () => {
  beforeAll(async () => {
    server.listen({ onUnhandledFrame: "error" })
    seed = await seedSourcesOrg("wsrc_sharepoint")
    env = parseEnv({
      ...process.env,
      MICROSOFT_ENTRA_CLIENT_ID: SP_CLIENT_ID,
      MICROSOFT_ENTRA_CLIENT_SECRET: "secret-client",
    })
  })
  beforeEach(() => {
    fake = fakeSharePoint()
    server.resetHandlers(...fake.handlers)
  })
  afterEach(() => vi.useRealTimers())
  afterAll(async () => {
    server.close()
    await seed.cleanup()
  })

  it("writes the pages and the documents of a site", async () => {
    const image = "44444444-2222-4333-8444-00000000000a"
    fake.state.images.set(image, { bytes: png() })
    addPage(1, { webparts: [textPart("<p>Text 1</p>"), imagePart(image)] })
    addFile(1, { name: "Plan.docx", bytes: fixture("sample.docx") })
    addFile(2, { name: "Report.pdf", bytes: fixture("sample.pdf") })
    addFile(3, { name: "Deck.pptx", bytes: fixture("sample.pptx") })
    const workspace = await setUp("sp-both", both)

    const write = await workspace.sync()

    const asset = `${PAGES}page-1--${pageId(1)}/assets/${image}--flow.png`
    expect(workspace.paths()).toEqual(
      [
        pagePath(1),
        asset,
        docPath(1, "plan"),
        docPath(2, "report"),
        docPath(3, "deck"),
      ].sort(),
    )
    expect(workspace.repository.get(asset)).toEqual(png())
    for (const path of [1, 2, 3].map((n) =>
      docPath(n, ["", "plan", "report", "deck"][n]),
    ))
      expect(workspace.text(path)).not.toContain("ctxpipe has no copy")
    expect(JSON.stringify(write)).not.toMatch(/tempauth|secret|@example/)
  })

  it("says why a document has no text", async () => {
    addFile(1, { name: "Film.mp4" })
    addFile(2, { name: "Big.pdf", size: 26 * 1024 * 1024 })
    addFile(3, { name: "Locked.pdf", bytes: fixture("encrypted.pdf") })
    addFile(4, { name: "Scan.pdf", bytes: fixture("image-only.pdf") })
    addFile(5, { name: "Bomb.docx", bytes: fixture("zip-bomb.docx") })
    addFile(6, { name: "Broken.docx", bytes: fixture("truncated.docx") })
    // The list says that it is small, but it is not.
    addFile(7, {
      name: "Lie.txt",
      size: 1,
      bytes: Buffer.alloc(25 * 1024 * 1024 + 1),
    })
    const workspace = await setUp("sp-reasons", onlyDocuments)

    await workspace.sync()

    for (const [n, stem, reason] of [
      [1, "film", "cannot read this type of file"],
      [2, "big", "larger than ctxpipe reads"],
      [3, "locked", "has a password"],
      [4, "scan", "only images"],
      [5, "bomb", "larger than ctxpipe reads"],
      [6, "broken", "could not read it"],
      [7, "lie", "larger than ctxpipe reads"],
    ] as const) {
      expect(workspace.text(docPath(n, stem))).toContain(reason)
      expect(workspace.text(docPath(n, stem))).toContain("url: https://acme")
    }
    expect(downloads()).toHaveLength(5)
  })

  it("reads only what changed, and follows a rename, a move and a delete", async () => {
    for (const n of [1, 2, 3, 4]) {
      addPage(n)
      addFile(n)
    }
    fake.state.files.set("01SPECS00001", { name: "Specs", isFolder: true })
    addFile(5, { parent: "01SPECS00001" })
    const workspace = await setUp("sp-changes", both)
    await workspace.sync()
    expect(downloads()).toHaveLength(5)

    await workspace.sync()
    expect(downloads()).toEqual([])
    // Only the newest page, because its time is the start of the next read.
    expect(pageReads()).toHaveLength(1)
    expect(requests(/delta/)).toHaveLength(1)

    addPage(1, { title: "New name", changed: "2026-11-08T08:00:00Z" })
    fake.state.pages.delete(pageId(2))
    addFile(1, { bytes: Buffer.from("Changed") })
    addFile(2, { name: "Renamed.txt" })
    fake.state.deleted.add(fileId(3))
    addFile(4, { parent: "01SPECS00001" })
    // The delta does not name the file in a folder with a new name.
    fake.state.files.set("01SPECS00001", { name: "Designs", isFolder: true })
    fake.state.changed = new Set([...[1, 2, 3, 4].map(fileId), "01SPECS00001"])
    await workspace.sync()

    expect(workspace.paths()).toEqual(
      [
        pagePath(1, "new-name"),
        pagePath(3),
        pagePath(4),
        docPath(1),
        docPath(2, "renamed"),
        docPath(4, "designs/file-4"),
        docPath(5, "designs/file-5"),
      ].sort(),
    )
    expect(workspace.text(docPath(1))).toContain("Changed")
  })

  it("reads all again after a commit that failed, and after an expired delta token", async () => {
    addFile(1)
    const workspace = await setUp("sp-again", onlyDocuments)
    await workspace.sync({ commitFails: true })
    await workspace.sync()
    expect(downloads()).toHaveLength(1)
    expect(workspace.paths()).toEqual([docPath(1)])

    fake.state.isDeltaExpired = true
    addFile(1, { bytes: Buffer.from("Changed") })
    addFile(2)
    await workspace.sync()
    expect(workspace.text(docPath(1))).toContain("Changed")
    expect(workspace.paths()).toEqual([docPath(1), docPath(2)])
  })

  it("leaves a draft out, and keeps the published copy of a page in edit", async () => {
    addPage(1)
    addPage(2, { level: "draft" })
    const workspace = await setUp("sp-drafts", onlyPages)
    await workspace.sync()
    expect(workspace.paths()).toEqual([pagePath(1)])

    addPage(1, {
      level: "checkout",
      changed: "2026-11-08T08:00:00Z",
      webparts: [textPart("<p>Not ready</p>")],
    })
    await workspace.sync()
    expect(workspace.text(pagePath(1))).toContain("Text 1")

    addPage(1, { webparts: [textPart("<p>Ready</p>")] })
    await workspace.sync()
    expect(workspace.text(pagePath(1))).toContain("Ready")
  })

  it("keeps the published copy when a page becomes a draft with a new title, or during the sync", async () => {
    addPage(1)
    addPage(2)
    const workspace = await setUp("sp-draft-late", onlyPages)
    await workspace.sync()
    const before = workspace.paths()

    addPage(1, { title: "New title", level: "draft" })
    addPage(2, {
      changed: "2026-11-08T08:00:00Z",
      ownLevel: "draft",
      webparts: [textPart("<p>Not ready</p>")],
    })
    await workspace.sync()
    expect(workspace.paths()).toEqual(before)
    expect(workspace.text(pagePath(2))).toContain("Text 2")

    addPage(1, { title: "New title" })
    addPage(2, { webparts: [textPart("<p>Ready</p>")] })
    await workspace.sync()
    expect(workspace.paths()).toEqual([pagePath(1, "new-title"), pagePath(2)])
    expect(workspace.text(pagePath(2))).toContain("Ready")
  })

  describe("images of a page", () => {
    const image = (n: number) => `44444444-2222-4333-8444-00000000000${n}`
    const imagePath = (n: number) =>
      `${PAGES}page-1--${pageId(1)}/assets/${image(n)}--flow.png`
    const images = (path: string) => path.includes("/assets/")

    it("copies only an image file of the Site Assets or of a selected library", async () => {
      const secret = { folder: "Restricted", drive: "b!AcmeRestrictedLibrary0" }
      fake.state.images.set(image(1), { bytes: png(), ...secret })
      fake.state.images.set(image(2), {
        bytes: png(),
        folder: "Shared%20Documents",
        drive: LIBRARY,
      })
      fake.state.images.set(image(3), {
        bytes: Buffer.from("PK a document"),
      })
      fake.state.images.set(image(4), {
        bytes: png(),
        mimeType: "application/pdf",
      })
      addPage(1, { webparts: [1, 2, 3, 4].map((n) => imagePart(image(n))) })
      const workspace = await setUp("sp-images", both)
      await workspace.sync()
      expect(workspace.paths().filter(images)).toEqual([imagePath(2)])
      expect(requests(/items\/01IMAGE00001\/content/)).toEqual([])

      const pages = await setUp("sp-images-pages", onlyPages)
      await pages.sync()
      expect(pages.paths().filter(images)).toEqual([])
    })

    it("comes to the last image of a page when the first ones fill a sync", async () => {
      for (const n of [1, 2, 3])
        fake.state.images.set(image(n), { bytes: png(24 * 1024 * 1024 + n) })
      addPage(1, { webparts: [1, 2, 3].map((n) => imagePart(image(n))) })
      const workspace = await setUp("sp-images-large", onlyPages)
      await workspace.sync()
      expect(workspace.paths().filter(images)).toHaveLength(2)
      await workspace.sync()
      expect(workspace.paths().filter(images)).toHaveLength(3)
    })

    it("does not wait for an image longer than the time of a page", async () => {
      fake.state.images.set(image(1), { bytes: png() })
      addPage(1, { webparts: [imagePart(image(1))] })
      fake.state.failures = [
        { match: /driveItem/, status: 429, retryAfter: "200" },
      ]
      const workspace = await setUp("sp-images-wait", onlyPages)
      await workspace.sync()
      expect(workspace.text(pagePath(1))).toContain("_Image not copied")

      fake.state.failures = []
      await workspace.sync()
      expect(workspace.paths()).toContain(imagePath(1))
    })
  })

  it("keeps an unchanged file in a folder with the name Assets", async () => {
    fake.state.files.set("01ASSETS0001", { name: "Assets", isFolder: true })
    addFile(1, { parent: "01ASSETS0001" })
    addFile(2)
    const workspace = await setUp("sp-assets-folder", onlyDocuments)
    await workspace.sync()
    const before = workspace.paths()
    expect(before).toContain(docPath(1, "assets/file-1"))

    addFile(2, { bytes: Buffer.from("Changed") })
    fake.state.changed.add(fileId(2))
    await workspace.sync()
    expect(downloads()).toHaveLength(1)
    expect(workspace.paths()).toEqual(before)
  })

  it("writes new addresses when the selected folder has a new name", async () => {
    const folder = { id: "01SPECS00001", name: "Specs" }
    fake.state.files.set(folder.id, { name: "Specs", isFolder: true })
    addFile(1, { name: "Plan.docx", parent: folder.id })
    fake.state.files.set("01OTHER00001", { name: "Other", isFolder: true })
    const scope = {
      sites: [
        {
          ...handbook,
          pages: false,
          libraries: [{ ...documents, folder }],
        },
      ],
    }
    fake.state.files.set(fileId(1), {
      name: "Plan.docx",
      parent: folder.id,
      bytes: fixture("sample.docx"),
    })
    const workspace = await setUp("sp-folder-name", scope)
    await workspace.sync()
    const [path = ""] = workspace.paths()
    expect(workspace.text(path)).toContain("/Specs/Plan.docx")

    fake.state.files.set(folder.id, { name: "Designs", isFolder: true })
    fake.state.changed.add(folder.id)
    await workspace.sync()
    expect(workspace.paths()).toEqual([path])
    expect(workspace.text(path)).toContain("/Designs/Plan.docx")

    // The delta gives the folder again, but its name is the same.
    await workspace.sync()
    expect(downloads()).toEqual([])
  })

  it("writes a new file that it cannot read with its link, and tries again", async () => {
    addFile(1)
    addFile(2)
    fake.state.failures = [{ match: /FILE000001\/content/, status: 403 }]
    const workspace = await setUp("sp-refused-file", onlyDocuments)
    await workspace.sync()
    expect(workspace.text(docPath(1))).toContain("The next sync tries again")
    expect(workspace.text(docPath(1))).toContain("url: https://acme")
    expect(workspace.text(docPath(2))).toContain("Text 2")

    fake.state.failures = []
    await workspace.sync()
    expect(workspace.text(docPath(1))).toContain("Text 1")
  })

  it("reads the list of libraries of a site one time", async () => {
    const policies = { id: "b!AcmeHandbookPoliciesLibrary", name: "Policies" }
    fake.state.libraries.push(policies)
    const workspace = await setUp("sp-two-libraries", {
      sites: [{ ...handbook, pages: false, libraries: [documents, policies] }],
    })
    await workspace.sync()
    expect(requests(/drives$/)).toHaveLength(1)
  })

  it("accepts an empty site", async () => {
    const workspace = await setUp("sp-empty", both)
    await workspace.sync()
    expect(workspace.paths()).toEqual([])
    expect(await workspace.status()).toBeNull()
    expect((await workspace.connection()).sourceSync?.failures).toEqual({})
  })

  it("keeps the files of a site whose grant is gone, and says so after the bounded tries", async () => {
    addPage(1)
    addFile(1)
    const workspace = await setUp("sp-grant", both)
    await workspace.sync()
    const before = workspace.paths()
    expect(before).toHaveLength(2)

    fake.state.sites.delete(HANDBOOK)
    expect(await workspace.access()).toContain(
      "cannot read the SharePoint site",
    )
    await workspace.sync()
    expect(await workspace.status()).toBeNull()
    await syncUntilLost(workspace.sync)
    expect(workspace.paths()).toEqual(before)
    expect(await workspace.status()).toMatchObject({
      status: "out_of_access",
      detail: expect.stringContaining("must grant the site"),
    })

    fake.state.sites.set(HANDBOOK, { name: "Handbook", path: "sites/handbook" })
    await workspace.sync()
    expect(await workspace.status()).toBeNull()
  })

  it("does not take empty lists of a site with files for a removal", async () => {
    addPage(1)
    addFile(1)
    const workspace = await setUp("sp-lists", both)
    await workspace.sync()
    const before = workspace.paths()

    fake.state.pages.clear()
    fake.state.deleted.add(fileId(1))
    fake.state.changed.add(fileId(1))
    await workspace.sync()

    expect(workspace.paths()).toEqual(before)
  })

  it.each([
    ["the list of the pages", "sp-no-pages", /pages/],
    ["each page", "sp-no-page", /pages\/5/],
  ])(
    "syncs the documents when SharePoint refuses %s",
    async (_name, slug, match) => {
      addPage(1)
      addFile(1)
      fake.state.failures = [{ match, status: 403 }]
      const workspace = await setUp(slug, both)
      await syncUntilLost(workspace.sync)
      expect(workspace.paths()).toEqual([docPath(1)])
      expect(await workspace.status()).toMatchObject({
        detail: expect.stringContaining("read the pages of the site Handbook"),
      })
    },
  )

  it("refuses a library that is not a library of its site", async () => {
    addFile(1)
    const workspace = await setUp("sp-foreign", {
      sites: [
        {
          id: POLICIES,
          name: "Policies",
          pages: false,
          libraries: [documents],
        },
      ],
    })
    await workspace.sync()
    expect(workspace.paths()).toEqual([])
    expect(requests(/drives\/b!/)).toEqual([])
  })

  it.each([
    ["fails", "sp-cut-list", 500],
    ["is refused", "sp-cut-refused", 403],
  ])(
    "deletes nothing when the next page of a list %s",
    async (_name, slug, status) => {
      fake.state.pageSize = 2
      for (const n of [1, 2, 3, 4, 5]) addFile(n)
      addPage(1)
      addPage(2)
      const workspace = await setUp(slug, both)
      await workspace.sync()
      const before = workspace.paths()

      // The first page of the delta comes, and the next one fails.
      fake.state.isDeltaExpired = true
      fake.state.pages.delete(pageId(2))
      fake.state.failures = [{ match: /delta/, status, after: 2 }]
      await workspace.sync()
      expect(workspace.paths()).toEqual(before)

      fake.state.failures = []
      await workspace.sync()
      expect(workspace.paths()).toHaveLength(before.length - 1)
    },
  )

  it("copies the start of a list above the limits, says so, and deletes nothing", async () => {
    fake.state.pageSize = 2
    for (const n of [1, 2, 3, 4, 5]) {
      addPage(n)
      addFile(n)
    }
    const workspace = await setUp("sp-list-limit", both)
    await workspace.sync()
    const before = workspace.paths()

    // The second page of each list comes after the time limit.
    vi.useFakeTimers({ toFake: ["Date"] })
    let now = Date.now()
    server.use(
      http.get(/root\/delta|microsoft\.graph\.sitePage$/, ({ request }) => {
        if (/[?&]skip=/.test(request.url)) now += 31 * 60 * 1000
        vi.setSystemTime(now)
      }),
    )
    fake.state.isDeltaExpired = true
    addPage(1, { changed: "2026-11-08T08:00:00Z", webparts: [] })
    addFile(1, { bytes: Buffer.from("Changed") })
    fake.state.pages.delete(pageId(2))
    const later = await setUp("sp-list-limit-new", onlyDocuments)
    await later.sync()
    // The top of the library is the other item of the first page.
    expect(later.paths()).toEqual([docPath(1), `${DOCS}index.md`])

    now = Date.now()
    await workspace.sync()
    expect(workspace.paths()).toEqual(
      [...before, `${PAGES}index.md`, `${DOCS}index.md`].sort(),
    )
    expect(workspace.text(pagePath(1))).toContain("has no text")
    expect(workspace.text(`${PAGES}index.md`)).toContain("Not all pages")

    // With the whole list, the sync is as before.
    vi.useRealTimers()
    server.resetHandlers(...fake.handlers)
    await workspace.sync()
    expect(workspace.paths()).toEqual(
      before.filter((path) => path !== pagePath(2)),
    )
    expect(workspace.text(docPath(1))).toContain("Changed")
  })

  it("deletes nothing when the last read of a list waits past the deadline", async () => {
    fake.state.pageSize = 2
    for (const n of [1, 2, 3, 4, 5]) addPage(n)
    const workspace = await setUp("sp-list-wait", onlyPages)
    await workspace.sync()
    const before = workspace.paths()

    const list = /pages\/microsoft\.graph\.sitePage$/
    vi.useFakeTimers({ toFake: ["Date"] })
    server.use(
      http.get(list, ({ request }) => {
        if (!/[?&]skip=/.test(request.url))
          vi.setSystemTime(Date.now() + 29 * 60 * 1000)
      }),
    )
    fake.state.pages.delete(pageId(1))
    fake.state.failures = [
      { match: list, status: 429, retryAfter: "200", after: 1 },
    ]
    await workspace.sync()
    expect(requests(list)).toHaveLength(2)
    expect(workspace.paths()).toEqual([...before, `${PAGES}index.md`].sort())
  })

  it("keeps what it read before a rate limit, and continues in the next sync", async () => {
    for (let n = 1; n <= 30; n += 1) addFile(n)
    fake.state.failures = [
      { match: /content/, status: 429, retryAfter: "900", after: 24 },
    ]
    const workspace = await setUp("sp-limit", onlyDocuments)

    await workspace.sync()
    const first = workspace.paths().length
    expect(first).toBeGreaterThan(0)
    expect(first).toBeLessThan(30)

    fake.state.failures = []
    await workspace.sync()
    expect(downloads()).toHaveLength(30 - first)
    expect(workspace.paths()).toHaveLength(30)

    // A changed file that did not download keeps its text until it does.
    addFile(1, { bytes: Buffer.from("Changed") })
    fake.state.changed.add(fileId(1))
    fake.state.failures = [{ match: /content/, status: 429, retryAfter: "900" }]
    await workspace.sync()
    expect(workspace.text(docPath(1))).toContain("Text 1")
    fake.state.failures = []
    fake.state.changed.clear()
    await workspace.sync()
    expect(workspace.text(docPath(1))).toContain("Changed")
  })

  it("stops a very large library at the text limit, and says so in a file", async () => {
    // 150 files of 500,000 characters are more than 64 MiB.
    const bytes = Buffer.from("x".repeat(499_000))
    for (let n = 1; n <= 150; n += 1)
      addFile(n, {
        bytes,
        changed: `2026-11-05T08:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}Z`,
      })
    const workspace = await setUp("sp-large", onlyDocuments)
    await workspace.sync()

    expect(workspace.text(`${DOCS}index.md`)).toContain(
      "Not all documents are here",
    )
    expect(workspace.paths()).toContain(docPath(150))
    expect(workspace.paths()).not.toContain(docPath(1))

    const before = workspace.paths()
    await workspace.sync()
    expect(downloads()).toEqual([])
    expect(workspace.paths()).toEqual(before)
  })

  it("keeps the files when Microsoft ends the access, and starts again after a reconnect", async () => {
    addFile(1)
    const workspace = await setUp("sp-revoked", onlyDocuments)
    await workspace.sync()
    fake.state.accessToken = "ended"
    fake.state.refusal = "invalid_grant"

    await workspace.sync()

    expect(workspace.paths()).toEqual([docPath(1)])
    expect((await workspace.connection()).status).toBe("revoked")
    expect(await workspace.status()).toEqual({
      status: "out_of_access",
      detail: expect.stringContaining("Reconnect SharePoint"),
    })
    await workspace.sync()
    expect(fake.state.requests).toEqual([])

    fake.state.refusal = null
    await saveMicrosoftConnection({
      type: "sharepoint",
      orgId: seed.orgId,
      env,
      connectionId: workspace.connectionId,
      account: { tenantId: SP_TENANT, accountId: SP_PERSON, name: "Robin Lee" },
      tokens: {
        accessToken: fake.state.accessToken,
        refreshToken: "secret-refresh-9",
        accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
      },
    })
    expect((await workspace.connection()).sharePointCheckpoints).toBeUndefined()
    await workspace.sync()
    expect(downloads()).toHaveLength(1)
  })
})
