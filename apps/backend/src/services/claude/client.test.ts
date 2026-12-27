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

import {
  ClaudeApiOffError,
  ClaudeContentUnavailableError,
  ClaudeKeyError,
  ClaudeListTooSlowError,
  ClaudeRateLimitedError,
  claudeKeyOrganizations,
  downloadClaudeArtifact,
  listClaudeArtifacts,
} from "./client.js"

const LIST = "https://api.anthropic.com/v1/compliance/apps/code/artifacts"
const ORG = "a1b2c3d4-e5f6-4789-a012-3456789abcde"
const apiKey = "sk-ant-api01-fixture"

/** The example of the API reference, with another id and name. */
const artifact = (over: Record<string, unknown> = {}) => ({
  id: "cart_01Plan",
  artifact_type: "code",
  name: "Rollout plan",
  organization_uuid: ORG,
  owner_user_id: "user_01Example",
  published_version_id: "1741803761-9f3a",
  read_mode: "org",
  updated_at: "2026-03-14T09:05:17.456789Z",
  user: { id: "user_01Example", email_address: "robin@example.com" },
  versions: [
    {
      id: "1741803761-9f3a",
      created_at: "2026-03-12T18:22:41.123456Z",
      name: "Rollout plan",
    },
  ],
  ...over,
})
const page = (data: unknown[], next: string | null = null) =>
  HttpResponse.json({ data, has_more: next !== null, next_page: next })

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 5_000 })
})
afterEach(() => {
  vi.useRealTimers()
  server.resetHandlers()
})
afterAll(() => server.close())

describe("listClaudeArtifacts", () => {
  it("reads each page, also after an empty one, and keeps only artifacts of the whole organization", async () => {
    const requests: URL[] = []
    server.use(
      http.get(LIST, ({ request }) => {
        const url = new URL(request.url)
        requests.push(url)
        expect(request.headers.get("x-api-key")).toBe(apiKey)
        expect(request.headers.get("anthropic-version")).toBe("2026-10-21")
        switch (url.searchParams.get("page")) {
          case null:
            return page(
              [
                artifact(),
                artifact({ id: "cart_01Own", name: "P1", read_mode: "owner" }),
                artifact({ id: "cart_01Few", name: "P2", read_mode: "users" }),
              ],
              "two",
            )
          case "two":
            return page([], "three")
          default:
            return page([
              artifact({ id: "cart_01Web", name: "P3", read_mode: "public" }),
              artifact({ id: "cart_01New", name: "P4", read_mode: "team" }),
              artifact({
                id: "cart_01Doc",
                artifact_type: "claude_docs",
                name: null,
                published_version_id: null,
                user: null,
                versions: [],
              }),
            ])
        }
      }),
    )
    const list = await listClaudeArtifacts({ apiKey, organizations: [ORG] })
    expect(list.next).toBeNull()
    expect([...list.organizations]).toEqual([ORG])
    expect(list.pages.map(({ cursor }) => cursor)).toEqual([
      null,
      "two",
      "three",
    ])
    expect(list.pages.flatMap(({ artifacts }) => artifacts)).toEqual([
      {
        id: "cart_01Plan",
        type: "code",
        name: "Rollout plan",
        organization: ORG,
        versionId: "1741803761-9f3a",
        // The time of the published version, not of the artifact.
        updatedAt: "2026-03-12T18:22:41.123456Z",
      },
      {
        id: "cart_01Doc",
        type: "claude_docs",
        name: null,
        organization: ORG,
        versionId: null,
        updatedAt: "2026-03-14T09:05:17.456789Z",
      },
    ])
    expect(JSON.stringify(list)).not.toMatch(/P[1-4]|robin|user_01/)
    expect(requests).toHaveLength(3)
    expect(requests[0]?.searchParams.getAll("organization_ids[]")).toEqual([
      ORG,
    ])
    // The docs: a time filter misses a change of the sharing state.
    expect(requests[0]?.search).not.toContain("updated_at")
  })

  it("stops on a cursor that comes back", async () => {
    server.use(http.get(LIST, () => page([artifact()], "same")))
    await expect(listClaudeArtifacts({ apiKey })).rejects.toThrow(
      "the same page cursor",
    )
  })

  it("reads a list of any length, and fails when it does not end in its time", async () => {
    let count = 0
    let minutes = 0
    server.use(
      http.get(LIST, () => {
        count += 1
        vi.setSystemTime(Date.now() + minutes * 60_000)
        return page([], count < 1_100 ? `page-${count}` : null)
      }),
    )
    expect((await listClaudeArtifacts({ apiKey })).next).toBeNull()
    expect(count).toBe(1_100)
    count = 0
    minutes = 10
    await expect(listClaudeArtifacts({ apiKey })).rejects.toThrow("did not end")
  })

  it("fails when the list goes on but gives no cursor", async () => {
    for (const next of [null, ""]) {
      server.use(
        http.get(LIST, () =>
          HttpResponse.json({
            data: [artifact()],
            has_more: true,
            next_page: next,
          }),
        ),
      )
      await expect(listClaudeArtifacts({ apiKey })).rejects.toThrow(
        "cannot read",
      )
    }
  })

  it("stops an interactive read early and says so", async () => {
    let count = 0
    server.use(http.get(LIST, () => page([], `page-${(count += 1)}`)))
    const list = await listClaudeArtifacts({ apiKey, interactivePages: 3 })
    expect(list.next).toBe("page-3")
    expect(count).toBe(3)
  })

  it("waits for a rate limit in the middle of the list and sends the same page again", async () => {
    const cursors: Array<string | null> = []
    server.use(
      http.get(LIST, ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("page")
        cursors.push(cursor)
        if (cursors.length === 2)
          return new HttpResponse(null, {
            status: 429,
            headers: { "retry-after": "25" },
          })
        return cursor ? page([artifact()]) : page([], "two")
      }),
    )
    const list = await listClaudeArtifacts({ apiKey })
    expect(cursors).toEqual([null, "two", "two"])
    expect(list.next).toBeNull()
  })

  it("does not let a person wait for a long rate limit", async () => {
    server.use(
      http.get(
        LIST,
        () =>
          new HttpResponse(null, {
            status: 429,
            headers: { "retry-after": "25" },
          }),
      ),
    )
    await expect(
      listClaudeArtifacts({ apiKey, interactivePages: 1 }),
    ).rejects.toBeInstanceOf(ClaudeRateLimitedError)
  })

  it.each([
    [401, "authentication_error", ClaudeKeyError],
    [403, "permission_error", ClaudeKeyError],
    [404, "not_found_error", ClaudeKeyError],
    [400, "invalid_request_error", ClaudeApiOffError],
    [500, "api_error", Error],
  ])(
    "names status %s, with no text of the answer",
    async (status, type, expected) => {
      const secret = `secret text ${apiKey}`
      server.use(
        http.get(LIST, () =>
          HttpResponse.json({ error: { type, message: secret } }, { status }),
        ),
      )
      const error = await listClaudeArtifacts({ apiKey }).catch((e) => e)
      expect(error).toBeInstanceOf(expected)
      expect(String(error)).not.toContain("secret")
    },
  )

  it("fails on a list that it cannot read, and does not quote it", async () => {
    server.use(
      http.get(LIST, () => page([artifact({ id: "../secret", name: 7 })])),
    )
    const error = await listClaudeArtifacts({ apiKey }).catch((e) => e)
    expect(String(error)).toBe(
      "Error: Claude sent a list that ctxpipe cannot read",
    )
  })

  it("refuses a version id that changes the path", async () => {
    server.use(
      http.get(LIST, () => page([artifact({ published_version_id: ".." })])),
    )
    await expect(listClaudeArtifacts({ apiKey })).rejects.toThrow("cannot read")
  })

  it("does not follow a redirect with the key", async () => {
    server.use(
      http.get(LIST, () => HttpResponse.redirect("https://evil.example/", 302)),
    )
    await expect(listClaudeArtifacts({ apiKey })).rejects.toThrow()
  })
})

describe("claudeKeyOrganizations", () => {
  it("decides only at the end of a list, and gives an error for a slow one", async () => {
    let count = 0
    let seconds = 0
    let last: unknown[] = [artifact({ read_mode: "owner" })]
    server.use(
      http.get(LIST, () => {
        count += 1
        vi.setSystemTime(Date.now() + seconds * 1_000)
        return count < 60 ? page([], `page-${count}`) : page(last)
      }),
    )
    // The clock of this file runs fast.
    vi.useFakeTimers({ toFake: ["Date"] })
    expect(await claudeKeyOrganizations(apiKey, [ORG])).toEqual([ORG])
    count = 0
    last = []
    expect(await claudeKeyOrganizations(apiKey, [ORG])).toEqual([])
    count = 0
    seconds = 20
    await expect(claudeKeyOrganizations(apiKey, [ORG])).rejects.toBeInstanceOf(
      ClaudeListTooSlowError,
    )
  })
})

describe("downloadClaudeArtifact", () => {
  it("reads the published version of a page, and the content of a Doc", async () => {
    const paths: string[] = []
    server.use(
      http.get(`${LIST}/*`, ({ request }) => {
        const url = new URL(request.url)
        paths.push(url.pathname.replace(/^.*\/artifacts/, "") + url.search)
        return new HttpResponse("# Hi", {
          headers: { "content-type": "Text/Markdown; charset=utf-8" },
        })
      }),
    )
    const content = await downloadClaudeArtifact(apiKey, {
      id: "cart_01Plan",
      versionId: "17-a",
    })
    expect(content).toEqual({
      mime: "text/markdown",
      bytes: Buffer.from("# Hi"),
    })
    await downloadClaudeArtifact(apiKey, { id: "cart_01Doc", versionId: null })
    expect(paths).toEqual([
      "/cart_01Plan/versions/17-a?multi_file_format=zip",
      "/cart_01Doc/content?multi_file_format=zip",
    ])
  })

  it("tells a deleted artifact from content that cannot be exported", async () => {
    let status = 404
    server.use(http.get(`${LIST}/*`, () => HttpResponse.json({}, { status })))
    const read = () =>
      downloadClaudeArtifact(apiKey, { id: "cart_01Plan", versionId: "1" })
    expect(await read()).toBeNull()
    status = 422
    await expect(read()).rejects.toBeInstanceOf(ClaudeContentUnavailableError)
    status = 401
    await expect(read()).rejects.toBeInstanceOf(ClaudeKeyError)
  })

  it("refuses a body that is not the one of the checksum, or that is too large", async () => {
    let body: Buffer = Buffer.from("half")
    let headers: Record<string, string> = { "content-md5": "AAAA" }
    server.use(http.get(`${LIST}/*`, () => new HttpResponse(body, { headers })))
    const read = () =>
      downloadClaudeArtifact(apiKey, { id: "cart_01Plan", versionId: "1" })
    await expect(read()).rejects.toThrow("not complete")
    headers = {}
    body = Buffer.alloc(32 * 1024 * 1024 + 1)
    await expect(read()).rejects.toBeInstanceOf(ClaudeContentUnavailableError)
  })
})
