import { http, HttpResponse } from "msw"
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

// The storage has no real address. msw answers the request.
vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
}))
// msw changes the function on the module object, and not a named import.
vi.mock("node:https", async (importOriginal) => {
  const actual = await importOriginal<{
    default: typeof import("node:https")
  }>()
  return {
    ...actual,
    request: (...input: Parameters<typeof actual.default.request>) =>
      actual.default.request(...input),
  }
})

import { parseEnv } from "../../config/env.js"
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
  APP,
  ENTRA_CLIENT_ID,
  fakeAzureDevOps,
  PERSON,
  SCREENSHOT,
  SHOP,
  TENANT,
  WIKI,
} from "../../test/azure-devops.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { gitBlobSha } from "../connectors/assets.js"
import { azureDevOpsContentRoot } from "./converter.js"
import { azureDevOpsSourceAdapter } from "./workspace-source-adapter.js"

let fake = fakeAzureDevOps()
const server = setupServer()

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
let env: ReturnType<typeof parseEnv>

type Content = "work-items" | "wiki"
const names = { [SHOP]: "Web Shop", [APP]: "Mobile App" }
const scopeOf = (...projects: Array<[keyof typeof names, ...Content[]]>) => ({
  organization: "acme",
  projects: projects.map(([id, ...include]) => ({
    id,
    name: names[id],
    include,
  })),
})
const rootOf = (id: keyof typeof names, content: Content) =>
  azureDevOpsContentRoot("acme", { id, name: names[id] }, content)
const itemPath = (id: number, project: keyof typeof names = SHOP) =>
  `${rootOf(project, "work-items")}${id}.md`

/** A connection, one Workspace, and the files of the Workspace. */
async function setUp(slug: string, scope: ReturnType<typeof scopeOf>) {
  const connectionId = await seed.addConnection("azure-devops", {
    tenantId: TENANT,
    accountId: PERSON,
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
        provider: "azure-devops",
        connectionId,
        scope,
        status: "ok",
        statusDetail: null,
      },
    ],
  })
  const repository = new Map<string, Buffer>()
  return {
    connectionId,
    repository,
    text: (path: string) => repository.get(path)?.toString("utf8"),
    paths: () => [...repository.keys()].sort(),
    connection: async () => {
      const connection = await getMicrosoftConnection(
        { type: "azure-devops", orgId: seed.orgId, connectionId },
        env,
      )
      if (!connection) throw new Error("no connection")
      return connection
    },
    status: () =>
      azureDevOpsSourceAdapter.syncStatus?.({
        orgId: seed.orgId,
        connectionId,
        scope,
      }),
    /** One sync. It commits as the writer does, or the commit fails. */
    async sync(options: { commitFails?: boolean } = {}) {
      fake.state.requests.length = 0
      const writes: WorkspaceSliceWrite[] = []
      await withLogger(createLogger({ test: "azure-devops-sources" }), () =>
        syncConnectionSources({
          orgId: seed.orgId,
          connectionId,
          env,
          adapter: azureDevOpsSourceAdapter,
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
              file.content ?? "",
              file.encoding === "base64" ? "base64" : "utf8",
            ),
          )
      }
      return write
    },
  }
}

const requests = (pattern: RegExp) =>
  fake.state.requests.filter((line) => pattern.test(line))
const addItem = (
  id: number,
  over: Partial<Parameters<typeof fake.state.items.set>[1]> = {},
) =>
  fake.state.items.set(id, {
    projectId: SHOP,
    changed: "2026-11-05T08:00:00Z",
    ...over,
  })
describe("Azure DevOps source adapter (Postgres + msw)", () => {
  beforeAll(async () => {
    server.listen({ onUnhandledFrame: "error" })
    seed = await seedSourcesOrg("wsrc_ado")
    env = parseEnv({
      ...process.env,
      MICROSOFT_ENTRA_CLIENT_ID: ENTRA_CLIENT_ID,
      MICROSOFT_ENTRA_CLIENT_SECRET: "secret-client",
    })
  })
  beforeEach(() => {
    fake = fakeAzureDevOps()
    server.resetHandlers(...fake.handlers)
  })
  afterEach(() => vi.useRealTimers())
  afterAll(async () => {
    server.close()
    await seed.cleanup()
  })

  it("reads 200 work items in one request, and asks for comments only of an item that has them", async () => {
    for (let id = 1; id <= 201; id += 1) addItem(id)
    addItem(7, { comments: [{ text: "<p>Done</p>" }] })
    const workspace = await setUp("ado-batch", scopeOf([SHOP, "work-items"]))

    await workspace.sync()

    expect(workspace.paths()).toHaveLength(201)
    expect(workspace.text(itemPath(7))).toContain("Done")
    expect(requests(/workitemsbatch/)).toHaveLength(2)
    expect(requests(/comments/)).toEqual([
      `GET /${SHOP}/_apis/wit/workItems/7/comments`,
    ])
  })

  it("reads only the changed work items in the next sync, and follows a delete, a rename and a move", async () => {
    for (const id of [1, 2, 3, 4])
      addItem(id, { comments: [{ text: "A comment" }] })
    const workspace = await setUp(
      "ado-changes",
      scopeOf([SHOP, "work-items"], [APP, "work-items"]),
    )
    await workspace.sync()
    expect(workspace.paths()).toEqual([1, 2, 3, 4].map((id) => itemPath(id)))

    const changed = "2026-12-02T08:00:00Z"
    fake.state.items.delete(1)
    addItem(2, {
      changed,
      fields: { "System.Title": "A new name" },
      comments: [{ text: "Another comment" }],
    })
    addItem(3, { changed, projectId: APP })
    await workspace.sync()

    expect(workspace.paths()).toEqual(
      [itemPath(2), itemPath(4), itemPath(3, APP)].sort(),
    )
    expect(workspace.text(itemPath(2))).toContain("# A new name")
    // Item 2 changed. Item 3 is new in its project. Item 4 stays unread.
    expect(requests(/comments/)).toHaveLength(1)

    fake.state.now = "2026-12-03T10:00:00Z"
    expect(await workspace.sync()).toBeUndefined()
    expect(await workspace.sync()).toBeUndefined()
    expect(requests(/workitemsbatch|comments/)).toEqual([])
  })

  it.each([
    ["the last commit failed", "commit"],
    ["a person changed a file", "edit"],
    ["another person reconnected", "reconnect"],
  ])("reads all work items again when %s", async (_, cause) => {
    for (const id of [1, 2]) addItem(id)
    const workspace = await setUp(
      `ado-full-${cause}`,
      scopeOf([SHOP, "work-items"]),
    )
    await workspace.sync({ commitFails: cause === "commit" })
    if (cause === "edit")
      workspace.repository.set(itemPath(1), Buffer.from("changed"))
    if (cause === "reconnect")
      await saveMicrosoftConnection({
        type: "azure-devops",
        orgId: seed.orgId,
        env,
        connectionId: workspace.connectionId,
        account: { tenantId: TENANT, accountId: SCREENSHOT, name: "Sam" },
        tokens: {
          accessToken: fake.state.accessToken,
          refreshToken: "secret-refresh",
          accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
        },
      })

    fake.state.now = "2026-12-03T10:00:00Z"
    await workspace.sync()

    expect(requests(/workitemsbatch/)).toHaveLength(1)
    expect(workspace.text(itemPath(1))).toContain("# Item 1")
    expect(workspace.text(itemPath(2))).toContain("# Item 2")
  })

  it("copies an attachment one time, and tries a failed download again", async () => {
    addItem(1, {
      relations: [
        {
          rel: "AttachedFile",
          url: `https://dev.azure.com/acme/_apis/wit/attachments/${SCREENSHOT}`,
          attributes: { name: "Total.png", resourceSize: 3 },
        },
      ],
    })
    const asset = `${rootOf(SHOP, "work-items")}assets/1/${SCREENSHOT}--total.png`
    const workspace = await setUp("ado-assets", scopeOf([SHOP, "work-items"]))
    // The first try ends with no answer, as in a network problem.
    server.use(
      http.get(
        "https://dev.azure.com/acme/:project/_apis/wit/attachments/:id",
        () => HttpResponse.error(),
      ),
    )
    await workspace.sync()
    expect(workspace.text(itemPath(1))).toContain("Total.png (not copied)")
    server.resetHandlers(...fake.handlers)

    fake.state.failures = []
    fake.state.now = "2026-12-02T10:00:00Z"
    await workspace.sync()
    expect(workspace.repository.get(asset)).toEqual(Buffer.from([1, 2, 3]))
    expect(workspace.text(itemPath(1))).toContain(
      `[Total.png](assets/1/${SCREENSHOT}--total.png)`,
    )

    addItem(1, {
      ...fake.state.items.get(1),
      changed: "2026-12-04T08:00:00Z",
      fields: { "System.Title": "New" },
    })
    await workspace.sync()
    expect(requests(/attachments/)).toEqual([])
    expect(workspace.paths()).toEqual([itemPath(1), asset].sort())
  })

  it("follows an attachment to the Azure storage with no token, and to no other host", async () => {
    addItem(1, {
      fields: {
        "System.Description": `<img src="https://dev.azure.com/acme/_apis/wit/attachments/${SCREENSHOT}?fileName=a.png">`,
      },
    })
    const tokens: Array<string | null> = []
    let target = "https://login.example/_signin"
    server.use(
      http.get(
        "https://dev.azure.com/acme/:project/_apis/wit/attachments/:id",
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: { location: target },
          }),
      ),
      http.get("https://shop1.blob.core.windows.net/files/a", ({ request }) => {
        tokens.push(request.headers.get("authorization"))
        return HttpResponse.arrayBuffer(new Uint8Array([4, 5]).buffer)
      }),
    )
    const workspace = await setUp("ado-storage", scopeOf([SHOP, "work-items"]))
    await workspace.sync()
    expect(workspace.paths()).toEqual([itemPath(1)])

    target = "https://shop1.blob.core.windows.net/files/a?sig=abc"
    addItem(1, { ...fake.state.items.get(1), changed: "2026-12-04T08:00:00Z" })
    await workspace.sync()
    expect(tokens).toEqual([null])
    expect(
      workspace.repository.get(
        `${rootOf(SHOP, "work-items")}assets/1/${SCREENSHOT}--a.png`,
      ),
    ).toEqual(Buffer.from([4, 5]))
  })

  it("mirrors the wiki tree, and moves a page that moved", async () => {
    fake.state.pages.set(1, { path: "/Home", content: "Welcome" })
    fake.state.pages.set(2, { path: "/Home/Rules", content: "Be kind" })
    fake.state.pages.set(3, {
      path: "/Plans",
      content: "[rules](/Home/Rules)",
    })
    const workspace = await setUp("ado-wiki", scopeOf([SHOP, "wiki"]))
    const wiki = `${rootOf(SHOP, "wiki")}shop-wiki--${WIKI}/`

    await workspace.sync()
    expect(workspace.paths()).toEqual([
      `${wiki}home--1/index.md`,
      `${wiki}home--1/rules--2/index.md`,
      `${wiki}plans--3/index.md`,
    ])

    fake.state.pages.set(2, { path: "/Plans/Rules", content: "Be kind" })
    await workspace.sync()
    expect(workspace.paths()).toEqual([
      `${wiki}home--1/index.md`,
      `${wiki}plans--3/index.md`,
      `${wiki}plans--3/rules--2/index.md`,
    ])
  })

  it("accepts an empty project, but keeps the files when all content goes away", async () => {
    const scope = scopeOf([SHOP, "work-items", "wiki"])
    const workspace = await setUp("ado-empty", scope)
    expect(await workspace.sync()).toBeUndefined()
    expect(await workspace.status()).toBeNull()

    addItem(1)
    fake.state.pages.set(1, { path: "/Home", content: "Welcome" })
    await workspace.sync()
    const before = workspace.paths()
    expect(before).toHaveLength(2)
    // The person lost the permission to see the work items and the wiki:
    // Azure DevOps gives empty lists, and no error.
    fake.state.items.clear()
    fake.state.pages.clear()
    await workspace.sync()
    expect(workspace.paths()).toEqual(before)
  })

  it("deletes the last work items of a project that are in the recycle bin or in another project", async () => {
    for (const id of [1, 2]) addItem(id)
    const workspace = await setUp("ado-last", scopeOf([SHOP, "work-items"]))
    await workspace.sync()
    const before = workspace.paths()
    expect(before).toHaveLength(2)

    fake.state.items.delete(1)
    fake.state.deleted.add(1)
    addItem(2, { projectId: APP })
    fake.state.omitted.add(2)
    // The person cannot read item 2, so nothing proves that it moved.
    await workspace.sync()
    expect(workspace.paths()).toEqual(before)

    fake.state.omitted.clear()
    await workspace.sync()
    expect(workspace.paths()).toEqual([])
    expect(await workspace.status()).toBeNull()
  })

  it("keeps the files of a project that the person lost, shows it, and syncs the other one", async () => {
    addItem(1)
    addItem(2, { projectId: APP })
    const scope = scopeOf([SHOP, "work-items"], [APP, "work-items"])
    const workspace = await setUp("ado-lost", scope)
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"))
    await workspace.sync()
    fake.state.projects.delete(SHOP)
    addItem(3, { projectId: APP })

    for (let cycle = 1; cycle <= SOURCE_ITEM_MAX_TRIES; cycle += 1) {
      vi.setSystemTime(new Date(Date.UTC(2026, 11, 1, cycle * 2)))
      await workspace.sync()
    }

    expect(workspace.paths()).toEqual(
      [itemPath(1), itemPath(2, APP), itemPath(3, APP)].sort(),
    )
    expect(await workspace.status()).toEqual({
      status: "out_of_access",
      detail: expect.stringContaining("project Web Shop of acme"),
    })
    expect(
      await azureDevOpsSourceAdapter.checkAccess?.({
        orgId: seed.orgId,
        connectionId: workspace.connectionId,
        scope,
        env,
      }),
    ).toEqual({ okDetail: expect.stringContaining("Web Shop") })
  })

  it.each([
    ["the list of work items", /wit\/wiql/],
    ["a batch of work items", /workitemsbatch/],
    ["the comments", /comments/],
    ["the list of wiki pages", /pagesbatch/],
    ["a wiki page", /wikis\/[^/]+\/pages$/],
  ])(
    "deletes no file when %s cannot be read to its end",
    async (name, match) => {
      for (const id of [1, 2]) addItem(id, { comments: [{ text: "Text" }] })
      fake.state.pages.set(1, { path: "/Home", content: "Welcome" })
      const workspace = await setUp(
        `ado-end-${name.replaceAll(" ", "-")}`,
        scopeOf([SHOP, "work-items", "wiki"]),
      )
      await workspace.sync()
      const before = workspace.paths()
      expect(before).toHaveLength(3)
      fake.state.items.delete(2)
      addItem(1, {
        changed: "2026-12-05T08:00:00Z",
        comments: [{ text: "New" }],
      })
      fake.state.failures = [{ match, status: 503 }]

      const write = await workspace.sync()

      expect(write?.deletePaths ?? []).toEqual([])
      expect(workspace.paths()).toEqual(before)
    },
  )

  it("stops at a rate limit that stays, and keeps the files that it did not read", async () => {
    addItem(1)
    addItem(2, { projectId: APP })
    const workspace = await setUp(
      "ado-limit",
      scopeOf([SHOP, "work-items"], [APP, "work-items"]),
    )
    await workspace.sync()
    fake.state.failures = [
      { match: new RegExp(`${SHOP}/_apis/wit/wiql`), status: 429 },
    ]

    expect(await workspace.sync()).toBeUndefined()

    expect(requests(/wiql/)).toHaveLength(6)
    expect(requests(new RegExp(APP))).toEqual([])
    expect(workspace.paths()).toHaveLength(2)
  })

  it("deletes the old files in the next sync that reads each list", async () => {
    addItem(1)
    addItem(2)
    fake.state.pages.set(1, { path: "/Home", content: "Welcome" })
    const workspace = await setUp(
      "ado-half-list",
      scopeOf([SHOP, "work-items", "wiki"]),
    )
    await workspace.sync()
    fake.state.items.delete(2)
    addItem(3)
    fake.state.failures = [{ match: /pagesbatch/, status: 500 }]
    await workspace.sync()
    expect(workspace.paths()).toHaveLength(4)

    fake.state.failures = []
    await workspace.sync()
    expect(workspace.paths()).toHaveLength(3)
    expect(workspace.paths()).not.toContain(itemPath(2))
  })

  it("refreshes a token that Azure DevOps refuses, at the tenant of the connection", async () => {
    addItem(1)
    const workspace = await setUp("ado-refresh", scopeOf([SHOP, "work-items"]))
    fake.state.accessToken = "ended"

    await workspace.sync()

    expect(workspace.paths()).toHaveLength(1)
    expect(fake.state.tokenRequests.map(({ url }) => url)).toEqual([
      `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`,
    ])
    expect(await workspace.connection()).toMatchObject({
      accessToken: "secret-access-2",
      refreshToken: "secret-refresh-2",
    })
  })

  it("keeps every file and marks the connection when the access was taken away", async () => {
    addItem(1)
    const workspace = await setUp("ado-revoked", scopeOf([SHOP, "work-items"]))
    await workspace.sync()
    fake.state.accessToken = "ended"
    fake.state.refusal = "invalid_grant"

    expect(await workspace.sync()).toBeUndefined()

    expect(workspace.paths()).toHaveLength(1)
    expect((await workspace.connection()).status).toBe("revoked")
    expect(await workspace.status()).toEqual({
      status: "out_of_access",
      detail: expect.stringContaining("Reconnect Azure DevOps"),
    })
    await workspace.sync()
    expect(fake.state.requests).toEqual([])
  })

  it("does not call the connection revoked when the operator's client secret ended", async () => {
    addItem(1)
    const workspace = await setUp("ado-secret", scopeOf([SHOP, "work-items"]))
    fake.state.accessToken = "ended"
    fake.state.refusal = "invalid_client"

    await workspace.sync()

    expect((await workspace.connection()).status).toBe("installed")
  })

  it("stops a very large project at the text limit, and says so in a file", async () => {
    // 150 items of 500,000 characters are more than 64 MiB.
    for (let id = 1; id <= 150; id += 1)
      addItem(id, {
        fields: { "System.Description": "x".repeat(499_000) },
      })
    const workspace = await setUp("ado-large", scopeOf([SHOP, "work-items"]))

    await workspace.sync()

    const note = `${rootOf(SHOP, "work-items")}index.md`
    expect(workspace.text(note)).toContain("Not all work items are here")
    expect(workspace.paths()).toContain(itemPath(150))
    expect(workspace.paths()).not.toContain(itemPath(1))

    // The next sync reads nothing, and does not add the old items.
    fake.state.now = "2026-12-02T10:00:00Z"
    await workspace.sync()
    expect(requests(/workitemsbatch/)).toEqual([])
    expect(workspace.paths()).toContain(note)

    // A smaller item makes room for the next old one.
    const before = workspace.paths().length
    addItem(150, { changed: "2026-12-02T11:00:00Z" })
    await workspace.sync()
    expect(requests(/workitemsbatch/).length).toBeLessThanOrEqual(2)
    expect(workspace.paths()).toHaveLength(before + 1)

    // When all of them fit, all are here, and the note goes away.
    for (let id = 2; id <= 149; id += 1) fake.state.items.delete(id)
    await workspace.sync()
    expect(workspace.paths()).toEqual([itemPath(1), itemPath(150)].sort())
  })

  it("does not count an edited work item two times", async () => {
    // 100 items of 500,000 characters are 48 MiB, and 60 edits are 29 MiB.
    const text = { "System.Description": "x".repeat(499_000) }
    for (let id = 1; id <= 100; id += 1) addItem(id, { fields: text })
    const workspace = await setUp("ado-edits", scopeOf([SHOP, "work-items"]))
    await workspace.sync()

    for (let id = 1; id <= 60; id += 1)
      addItem(id, { fields: text, changed: "2026-12-02T10:00:00Z" })
    fake.state.now = "2026-12-03T10:00:00Z"
    await workspace.sync()

    expect(requests(/workitemsbatch/)).toHaveLength(1)
    expect(workspace.paths()).toHaveLength(100)
  })

  it("reads a work item again that the batch left out, and no other one", async () => {
    addItem(1)
    addItem(2)
    fake.state.omitted.add(2)
    const workspace = await setUp("ado-omitted", scopeOf([SHOP, "work-items"]))
    await workspace.sync()
    expect(workspace.paths()).toEqual([itemPath(1)])

    fake.state.omitted.clear()
    fake.state.now = "2026-12-02T10:00:00Z"
    await workspace.sync()
    expect(fake.state.batches.at(-1)).toEqual([2])
    expect(workspace.paths()).toEqual([itemPath(1), itemPath(2)])
  })

  it("reads the project one time for its work items and its wiki", async () => {
    addItem(1)
    fake.state.pages.set(1, { path: "/Home", content: "Welcome" })
    const workspace = await setUp(
      "ado-one-read",
      scopeOf([SHOP, "work-items", "wiki"]),
    )
    await workspace.sync()
    expect(requests(/_apis\/projects/)).toHaveLength(1)
  })

  it("asks for at most 100 files of one work item", async () => {
    addItem(1, {
      relations: Array.from({ length: 101 }, (_, index) => ({
        rel: "AttachedFile",
        url: `https://dev.azure.com/acme/_apis/wit/attachments/99999999-2222-4333-8444-${String(index).padStart(12, "0")}`,
        attributes: { name: "a.png", resourceSize: 3 },
      })),
    })
    fake.state.failures = [{ match: /attachments/, status: 404 }]
    const workspace = await setUp("ado-files", scopeOf([SHOP, "work-items"]))
    await workspace.sync()
    expect(requests(/attachments/)).toHaveLength(100)
  })
})
