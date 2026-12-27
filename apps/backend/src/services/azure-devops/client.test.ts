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
  type AzureDevOpsApi,
  downloadWorkItemAttachment,
  getAzureDevOpsProject,
  listWikiPages,
  listWorkItemComments,
  listWorkItemIds,
} from "./client.js"

const PROJECT = "11111111-2222-4333-8444-000000000001"
const WIKI = "77777777-2222-4333-8444-000000000001"
const base = `https://dev.azure.com/acme/${PROJECT}/_apis`
const api = (): AzureDevOpsApi => ({
  withToken: (call) => call("secret-token"),
  isInteractive: false,
  pausedUntil: 0,
})

const server = setupServer()

describe("Azure DevOps client", () => {
  beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
  afterEach(() => {
    server.resetHandlers()
    vi.useRealTimers()
  })
  afterAll(() => server.close())

  it("waits longer before each next try, and gives up after six", async () => {
    let tries = 0
    server.use(
      http.get("https://dev.azure.com/acme/_apis/projects/:id", () => {
        tries += 1
        return HttpResponse.json(
          { message: "robin@example.com" },
          { status: 503 },
        )
      }),
    )
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    const delays: number[] = []
    const timeout = vi.spyOn(globalThis, "setTimeout")

    const result = getAzureDevOpsProject(api(), "acme", PROJECT).catch(
      (error: unknown) => String(error),
    )
    while (tries < 6) {
      await vi.advanceTimersByTimeAsync(40_000)
      await new Promise((resolve) => setImmediate(resolve))
    }

    expect(await result).toBe(
      "AzureDevOpsApiError: The Azure DevOps request failed (503)",
    )
    for (const [, delay] of timeout.mock.calls)
      if (delay && delay >= 1_000) delays.push(Math.floor(delay / 1_000))
    expect(delays).toHaveLength(5)
    expect(delays).toEqual([...delays].sort((a, b) => a - b))
  })

  it("waits before the next request when a good answer has Retry-After", async () => {
    server.use(
      http.get("https://dev.azure.com/acme/_apis/projects/:id", () =>
        HttpResponse.json(
          { id: PROJECT, name: "Shop" },
          { headers: { "retry-after": "30" } },
        ),
      ),
    )
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] })
    const connection = api()
    await getAzureDevOpsProject(connection, "acme", PROJECT)
    const timeout = vi.spyOn(globalThis, "setTimeout")

    const second = getAzureDevOpsProject(connection, "acme", PROJECT)

    expect(timeout.mock.calls.map(([, delay]) => delay)).toEqual([30_000])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await second).toMatchObject({ name: "Shop" })
  })

  it("does not wait for a limit after the deadline of a download, but the next request does", async () => {
    let tries = 0
    server.use(
      http.get(`${base}/wit/attachments/:id`, () => {
        tries += 1
        return HttpResponse.json(
          {},
          { status: 429, headers: { "retry-after": "60" } },
        )
      }),
    )
    const connection = api()

    await expect(
      downloadWorkItemAttachment(connection, "acme", PROJECT, WIKI, {
        maxBytes: 10,
        deadlineAt: Date.now() + 5_000,
      }),
    ).rejects.toThrow("deadline")

    expect(tries).toBe(1)
    expect(connection.pausedUntil).toBeGreaterThan(Date.now() + 50_000)
  })

  it("never follows a redirect, and never sends the token to another host", async () => {
    const seen: string[] = []
    server.use(
      http.get("https://dev.azure.com/acme/_apis/projects/:id", () =>
        HttpResponse.json(null, {
          status: 302,
          headers: { location: "https://evil.example/" },
        }),
      ),
      http.get("https://evil.example/", ({ request }) => {
        seen.push(request.url)
        return HttpResponse.json({})
      }),
    )

    expect(await getAzureDevOpsProject(api(), "acme", PROJECT)).toBeNull()
    expect(seen).toEqual([])
    await expect(
      getAzureDevOpsProject(api(), "evil.example/x", PROJECT),
    ).rejects.toThrow()
  })

  it("asks for the next work items after the last id of a full page", async () => {
    const queries: string[] = []
    server.use(
      http.post(`${base}/wit/wiql`, async ({ request }) => {
        const { query } = (await request.json()) as { query: string }
        queries.push(query)
        const start = Number(/\[System\.Id\] > (\d+)/.exec(query)?.[1])
        return HttpResponse.json({
          asOf: `2026-12-0${queries.length}T10:00:00.12Z`,
          workItems: Array.from({ length: start ? 1 : 10_000 }, (_, index) => ({
            id: start + index + 1,
          })),
        })
      }),
    )

    const { ids, asOf } = await listWorkItemIds(api(), "acme", PROJECT)

    expect(ids).toHaveLength(10_001)
    // A change during the second page is after this time.
    expect(asOf).toBe("2026-12-01T10:00:00.12Z")
    expect(queries).toHaveLength(2)
    expect(queries[1]).toContain("[System.Id] > 10000")
    await expect(
      listWorkItemIds(api(), "acme", PROJECT, "2026' OR 1=1"),
    ).rejects.toThrow()
  })

  it("reads each page of comments, and leaves out a deleted one", async () => {
    server.use(
      http.get(`${base}/wit/workItems/7/comments`, ({ request }) =>
        HttpResponse.json(
          new URL(request.url).searchParams.get("continuationToken")
            ? { comments: [{ id: 3, text: "Last" }] }
            : {
                comments: [
                  { id: 1, text: "First" },
                  { id: 2, text: "Gone", isDeleted: true },
                ],
                continuationToken: "next",
              },
        ),
      ),
    )

    const comments = await listWorkItemComments(api(), "acme", PROJECT, 7)

    expect(comments.map((comment) => comment.text)).toEqual(["First", "Last"])
  })

  it("fails when a list gives the same page again", async () => {
    server.use(
      http.post(`${base}/wiki/wikis/${WIKI}/pagesbatch`, () =>
        HttpResponse.json(
          { value: [{ id: 1, path: "/Home" }] },
          { headers: { "x-ms-continuationtoken": "same" } },
        ),
      ),
    )

    await expect(
      listWikiPages(api(), "acme", PROJECT, { id: WIKI, name: "Shop.wiki" }),
    ).rejects.toThrow("repeated a page")
  })
})
