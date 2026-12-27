import { delay, HttpResponse, http } from "msw"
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

import {
  fakeSharePoint,
  HANDBOOK,
  LIBRARY,
  textPart,
} from "../../test/sharepoint.js"
import type { MicrosoftGraph } from "../microsoft-graph/request.js"
import {
  downloadSharePointFile,
  getSharePointPage,
  getSharePointSite,
  listSharePointFolders,
  listSharePointLibraries,
  listSharePointPages,
  parseSharePointSiteUrl,
  readSharePointDelta,
} from "./client.js"

const PAGE = "55555555-2222-4333-8444-00000000000a"
const DELTA = `https://graph.microsoft.com/v1.0/drives/${LIBRARY}/root/delta`

let fake = fakeSharePoint()
const server = setupServer()
const graph = (over: Partial<MicrosoftGraph> = {}): MicrosoftGraph => ({
  withToken: (call) => call("secret-access-1"),
  isInteractive: false,
  pausedUntil: 0,
  ...over,
})
const messageOf = (result: Promise<unknown>) =>
  result.then(
    () => "no error",
    (error: unknown) => String(error),
  )

describe("SharePoint client", () => {
  beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
  beforeEach(() => {
    fake = fakeSharePoint()
    server.resetHandlers(...fake.handlers)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    server.resetHandlers()
  })
  afterAll(() => server.close())

  it.each([
    ["https://acme.sharepoint.com/sites/Handbook", "sites/Handbook"],
    [
      "https://acme.sharepoint.com/sites/handbook/SitePages/A.aspx",
      "sites/handbook",
    ],
    [
      "https://acme.sharepoint.com/:w:/r/teams/Core%20Team/a.docx",
      "teams/Core Team",
    ],
    [" https://acme.sharepoint.com/ ", null],
  ])("reads the site address %s", (address, path) => {
    expect(parseSharePointSiteUrl(address)).toEqual({
      host: "acme.sharepoint.com",
      path,
    })
  })

  it.each([
    "acme",
    "http://acme.sharepoint.com/sites/a",
    "https://acme.sharepoint.com.evil.com/sites/a",
    "https://evil.com/acme.sharepoint.com/sites/a",
    "https://acme.sharepoint.com:8443/sites/a",
    "https://acme-my.sharepoint.com/personal/robin",
    "https://acme.sharepoint.com/sites/%E0%A4%A",
  ])("refuses the address %s", (address) => {
    expect(parseSharePointSiteUrl(address)).toBeNull()
  })

  it("finds a granted site with its libraries and folders", async () => {
    fake.state.files.set("01SPECS00001", { name: "Specs", isFolder: true })
    fake.state.files.set("01PLAN000001", { name: "Plan.docx" })

    const site = await getSharePointSite(graph(), {
      host: "acme.sharepoint.com",
      path: "sites/handbook",
    })

    expect(site).toMatchObject({ id: HANDBOOK, displayName: "Handbook" })
    expect(await listSharePointLibraries(graph(), HANDBOOK)).toMatchObject([
      { id: LIBRARY, name: "Documents" },
    ])
    expect(await listSharePointFolders(graph(), LIBRARY)).toEqual([
      { id: "01SPECS00001", name: "Specs" },
    ])
  })

  it("gives no site without a grant, and no text of Microsoft in the error", async () => {
    fake.state.sites.clear()
    expect(await getSharePointSite(graph(), HANDBOOK)).toBeNull()
    expect(
      await getSharePointSite(graph(), {
        host: "acme.sharepoint.com",
        path: "sites/handbook",
      }),
    ).toBeNull()
    expect(await messageOf(listSharePointLibraries(graph(), HANDBOOK))).toBe(
      "MicrosoftGraphError: The Microsoft Graph request failed (403)",
    )
  })

  it("reads each page of a list, and gives a web part with a wrong form no text", async () => {
    fake.state.pageSize = 1
    for (const id of [PAGE, PAGE.replace("a", "b")])
      fake.state.pages.set(id, {
        title: "On call",
        changed: "2026-11-05T08:00:00Z",
        webparts: [
          textPart("<p>Text</p>"),
          { data: { serverProcessedContent: { links: "no" } } },
        ],
      })
    expect(await listSharePointPages(graph(), HANDBOOK)).toMatchObject({
      pages: [{ id: PAGE }, {}],
      isCut: false,
    })
    const page = await getSharePointPage(graph(), HANDBOOK, PAGE)
    const parts = page?.canvasLayout?.horizontalSections?.[0]?.columns?.[0]
    expect(parts?.webparts).toMatchObject([
      { innerHtml: "<p>Text</p>" },
      { data: { serverProcessedContent: { links: null } } },
    ])
  })

  it("sends the download no token, and shows its URL in no error", async () => {
    fake.state.files.set("01PLAN000001", {
      name: "Plan.txt",
      bytes: Buffer.from("text"),
    })
    const bytes = await downloadSharePointFile(
      graph(),
      LIBRARY,
      "01PLAN000001",
      100,
    )
    expect(bytes.toString()).toBe("text")
    expect(fake.state.authorizations).toEqual([null])

    const large = await messageOf(
      downloadSharePointFile(graph(), LIBRARY, "01PLAN000001", 3),
    )
    expect(large).toMatch(/larger than 3 bytes/)
    server.use(
      http.get("https://acme.sharepoint.com/*", () => HttpResponse.error()),
    )
    const lost = await messageOf(
      downloadSharePointFile(graph(), LIBRARY, "01PLAN000001", 100),
    )
    expect(lost).toBe(
      "MicrosoftGraphError: The Microsoft Graph request failed (0)",
    )
  })

  it.each(["evil.com", "acme.sharepoint.com.evil.com", "127.0.0.1", "svc.ms"])(
    "does not follow a download to %s",
    async (host) => {
      fake.state.downloadHost = host
      const error = await messageOf(
        downloadSharePointFile(graph(), LIBRARY, "01PLAN000001", 100),
      )
      expect(error).toContain("unknown host")
      expect(error).not.toContain("secret")
      expect(fake.state.authorizations).toEqual([])
    },
  )

  it.each([
    ["leaves Microsoft Graph", "https://evil.com/v1.0/drives"],
    ["leaves the API", "https://graph.microsoft.com/beta/drives"],
    ["repeats a page", DELTA],
  ])("fails when a list %s", async (_name, next) => {
    let requests = 0
    server.use(
      http.get(DELTA, () => {
        requests += 1
        return HttpResponse.json({ value: [], "@odata.nextLink": next })
      }),
    )
    expect(await messageOf(readSharePointDelta(graph(), LIBRARY))).toMatch(
      /not a URL of Microsoft Graph|repeated a list page/,
    )
    expect(requests).toBeLessThanOrEqual(2)
  })

  it("fails when a delta ends with no delta link", async () => {
    server.use(http.get(DELTA, () => HttpResponse.json({ value: [] })))
    expect(await messageOf(readSharePointDelta(graph(), LIBRARY))).toContain(
      "no delta link",
    )
  })

  it("asks for a full list when the delta token ended", async () => {
    fake.state.isDeltaExpired = true
    expect(
      await readSharePointDelta(graph(), LIBRARY, `${DELTA}?token=old`),
    ).toBeNull()
  })

  it("waits as long as SharePoint asks for, and gives up after six tries", async () => {
    fake.state.failures = [{ match: /drives$/, status: 429 }]
    expect(
      await messageOf(listSharePointLibraries(graph(), HANDBOOK)),
    ).toContain("(429)")
    expect(fake.state.requests).toHaveLength(6)

    // A long wait is for the next sync.
    fake.state.requests.length = 0
    fake.state.failures = [{ match: /drives$/, status: 503, retryAfter: "900" }]
    await messageOf(listSharePointLibraries(graph(), HANDBOOK))
    expect(fake.state.requests).toHaveLength(1)
  })

  it.each([
    ["waits on Retry-After", 200_000],
    ["does not answer", 300],
  ])(
    "ends a list at its deadline when the last read %s",
    async (name, left) => {
      let skipped = 0
      const now = Date.now
      vi.spyOn(Date, "now").mockImplementation(() => now() + skipped)
      let requests = 0
      server.use(
        http.get(DELTA, async ({ request }) => {
          requests += 1
          if (!request.url.includes("skip")) {
            skipped = 30 * 60 * 1000 - left
            return HttpResponse.json({
              value: [{ id: "01PLAN000001" }],
              "@odata.nextLink": `${DELTA}?skip=1`,
            })
          }
          if (name === "does not answer") await delay("infinite")
          return HttpResponse.json(
            {},
            { status: 429, headers: { "retry-after": "250" } },
          )
        }),
      )
      const start = now()
      const list = await readSharePointDelta(graph(), LIBRARY)
      expect(now() - start).toBeLessThan(3_000)
      expect(requests).toBe(2)
      // The start of the list, with no link: the caller deletes nothing.
      expect([...(list?.items.keys() ?? [])]).toEqual(["01PLAN000001"])
      expect(list?.deltaLink).toBeNull()
    },
  )

  it("counts the bytes of a list, and not its characters", async () => {
    // 62 MB for each page, in 31 million characters.
    const text = "é".repeat(31_000_000)
    let requests = 0
    server.use(
      http.get(DELTA, () => {
        requests += 1
        return HttpResponse.json({
          value: [{ id: `01PLAN00000${requests}`, name: text }],
          "@odata.nextLink": `${DELTA}?skip=${requests}`,
        })
      }),
    )
    const list = await readSharePointDelta(graph(), LIBRARY)
    expect(requests).toBe(3)
    expect(list?.items.size).toBe(2)
    expect(list?.deltaLink).toBeNull()
  })
})
