import { delay, HttpResponse, http } from "msw"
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

import { advanceTimersAndNetwork } from "../../../../../shared/msw-fake-timers.js"
import {
  getSentryProject,
  listSentryIssues,
  listSentryProjects,
  SentryUnauthorizedError,
  SentryUnavailableError,
  verifySentryAccess,
} from "./client.js"

const API = "https://us.sentry.io/api/0"
const access = {
  apiHost: "us.sentry.io" as const,
  organizationSlug: "acme",
  apiToken: "token",
}
const requests: URL[] = []
const server = setupServer()

/** The `Link` header of Sentry: `next` is always there. */
const link = (cursor: string, more: boolean) => ({
  Link: `<${API}/x/?&cursor=0:0:1>; rel="previous"; results="false"; cursor="0:0:1", <${API}/x/?&cursor=${cursor}>; rel="next"; results="${more}"; cursor="${cursor}"`,
})

/**
 * One issue as the docs show it, with more fields than the mirror reads:
 * https://docs.sentry.io/api/events/list-an-organizations-issues/
 */
const issue = (n: number, overrides: Record<string, unknown> = {}) => ({
  id: String(n),
  shortId: `WEB-APP-${n}`,
  title: "TypeError: cart is undefined",
  culprit: "checkout(src/cart)",
  permalink: `https://acme.sentry.io/issues/${n}/`,
  logger: null,
  level: "error",
  status: "unresolved",
  substatus: "ongoing",
  statusDetails: {},
  isPublic: false,
  platform: "javascript",
  project: { id: "1", name: "Web App", slug: "web-app" },
  type: "error",
  metadata: {
    type: "TypeError",
    value: "not-mirrored",
    filename: "src/cart.ts",
    function: "checkout",
  },
  numComments: 2,
  assignedTo: {
    type: "user",
    id: "7",
    name: "Sam Rivera",
    email: "not-mirrored@example.com",
  },
  annotations: [
    { displayName: "SHOP-12", url: "https://linear.app/acme/issue/SHOP-12" },
  ],
  count: "12",
  userCount: 3,
  firstSeen: "2026-11-06T21:19:55Z",
  lastSeen: "2026-12-06T21:19:55Z",
  lifetime: { count: "345", userCount: 5, firstSeen: "2025-02-03T04:05:06Z" },
  ...overrides,
})

beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
afterEach(() => {
  server.resetHandlers()
  requests.length = 0
  vi.useRealTimers()
})
afterAll(() => server.close())

describe("listSentryIssues", () => {
  const read = () => listSentryIssues({ ...access, projectId: "1" })
  const issuesUrl = `${API}/organizations/acme/issues/`

  it("reads a page of issues and all that the files show in one request", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-12-25T10:00:00.000Z"),
    })
    server.use(
      http.get(issuesUrl, ({ request }) => {
        requests.push(new URL(request.url))
        expect(request.headers.get("authorization")).toBe("Bearer token")
        return HttpResponse.json(
          [
            issue(1),
            issue(2, {
              status: "resolved",
              assignedTo: { type: "team", id: "3", name: "storefront" },
              statusDetails: {
                inCommit: {
                  id: "abc1234def5678",
                  message: "not-mirrored",
                  author: { email: "not-mirrored@example.com" },
                  repository: {
                    name: "acme/web-app",
                    url: "https://github.com/acme/web-app",
                  },
                  pullRequest: {
                    id: "17",
                    title: "Guard the cart",
                    message: "not-mirrored",
                    externalUrl: "https://github.com/acme/web-app/pull/17",
                  },
                },
              },
            }),
          ],
          { headers: link("0:100:0", false) },
        )
      }),
    )

    const issues = await read()

    expect(requests).toHaveLength(1)
    expect(Object.fromEntries(requests[0]?.searchParams ?? [])).toEqual({
      project: "1",
      query: "issue.category:error",
      sort: "date",
      limit: "100",
      start: "2026-09-26T10:00:00",
      end: "2026-12-25T10:00:00",
      groupStatsPeriod: "",
    })
    expect(issues[0]).toMatchObject({
      shortId: "WEB-APP-1",
      file: "src/cart.ts",
      function: "checkout",
      // The values of the full life, not of the 90 days.
      count: 345,
      firstSeen: "2025-02-03T04:05:06Z",
      assignee: { type: "user", name: "Sam Rivera" },
      tickets: [
        { name: "SHOP-12", url: "https://linear.app/acme/issue/SHOP-12" },
      ],
    })
    expect(issues[1]?.fix.commit).toEqual({
      sha: "abc1234def5678",
      repositoryUrl: "https://github.com/acme/web-app",
      pullRequest: {
        number: "17",
        title: "Guard the cart",
        url: "https://github.com/acme/web-app/pull/17",
      },
    })
    expect(JSON.stringify(issues)).not.toContain("not-mirrored")
  })

  it("keeps one time range, and one file for an issue on two pages", async () => {
    server.use(
      http.get(issuesUrl, ({ request }) => {
        const url = new URL(request.url)
        requests.push(url)
        const n = requests.length
        return HttpResponse.json([issue(n), issue(n + 1)], {
          headers: link(`0:${n}00:0`, n < 5),
        })
      }),
    )

    const issues = await read()

    expect(requests.map((url) => url.searchParams.get("cursor"))).toEqual([
      null,
      "0:100:0",
      "0:200:0",
      "0:300:0",
      "0:400:0",
    ])
    expect(
      new Set(requests.map((url) => url.searchParams.get("end"))).size,
    ).toBe(1)
    // An issue on two pages gives one file.
    expect(issues.map((item) => item.id)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
    ])
  })

  it("reads small pages until it has 500 issues, and no more", async () => {
    server.use(
      http.get(issuesUrl, ({ request }) => {
        requests.push(new URL(request.url))
        const n = requests.length
        return HttpResponse.json(
          Array.from({ length: 80 }, (_, i) => issue(n * 100 + i)),
          { headers: link(`0:${n}00:0`, true) },
        )
      }),
    )
    expect(await read()).toHaveLength(500)
    expect(requests).toHaveLength(7)
  })

  it.each([
    ["a next page with no cursor", `<${API}/x/>; rel="next"; results="true"`],
    ["a next link with no result", `<${API}/x/>; rel="next"; cursor="0:1:0"`],
    ["only a previous link", `<${API}/x/>; rel="previous"; results="false"`],
    ["no link", undefined],
  ])("throws on a list with %s", async (_name, value) => {
    server.use(
      http.get(issuesUrl, () =>
        HttpResponse.json([issue(1)], {
          headers: value ? { Link: value } : {},
        }),
      ),
    )
    await expect(read()).rejects.toThrow("without its next page")
  })

  it.each([
    ["no JSON", "jo.smith@example.com {"],
    [
      "another shape",
      JSON.stringify([issue(1, { status: { a: "jo.smith" } })]),
    ],
  ])("throws no text of an answer with %s", async (_name, answer) => {
    server.use(
      http.get(issuesUrl, () =>
        HttpResponse.text(answer, { headers: link("0:100:0", false) }),
      ),
    )
    const error = await read().catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(SentryUnavailableError)
    expect(error).toHaveProperty(
      "message",
      "Sentry issue list gave an answer that ctxpipe cannot read",
    )
    expect(error).not.toHaveProperty("cause")
  })

  it("throws when the pages do not end and hold few issues", async () => {
    server.use(
      http.get(issuesUrl, ({ request }) => {
        requests.push(new URL(request.url))
        return HttpResponse.json([issue(1)], {
          headers: link(`0:${requests.length}00:0`, true),
        })
      }),
    )
    await expect(read()).rejects.toThrow("too many pages")
    expect(requests).toHaveLength(50)
  })

  it("throws when Sentry gives the same cursor again: a missing issue is a delete", async () => {
    server.use(
      http.get(issuesUrl, ({ request }) => {
        requests.push(new URL(request.url))
        return HttpResponse.json([issue(1)], {
          headers: link("0:100:0", true),
        })
      }),
    )
    await expect(read()).rejects.toThrow("same page cursor twice")
    expect(requests).toHaveLength(2)
  })

  it("waits for the rate limit reset and sends the same request again", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "Date"],
      now: new Date("2026-12-25T10:00:00.000Z"),
    })
    server.use(
      http.get(issuesUrl, ({ request }) => {
        requests.push(new URL(request.url))
        return requests.length === 1
          ? HttpResponse.json(
              { detail: "Too many requests" },
              {
                status: 429,
                headers: {
                  "X-Sentry-Rate-Limit-Reset": String(
                    Date.parse("2026-12-25T10:00:07.000Z") / 1000,
                  ),
                },
              },
            )
          : HttpResponse.json([], { headers: link("0:100:0", false) })
      }),
    )

    const issues = read()
    await vi.advanceTimersByTimeAsync(6_900)
    expect(requests).toHaveLength(1)
    await advanceTimersAndNetwork({ vi, server }, 100)

    expect(await issues).toEqual([])
    expect(requests[1]?.href).toBe(requests[0]?.href)
  })

  it("throws a typed error when Sentry refuses the token", async () => {
    server.use(
      http.get(issuesUrl, () =>
        HttpResponse.json({ detail: "Invalid token" }, { status: 401 }),
      ),
    )
    await expect(read()).rejects.toBeInstanceOf(SentryUnauthorizedError)
  })
})

describe("getSentryProject", () => {
  const read = (timeoutMs?: number) =>
    getSentryProject({ ...access, projectSlug: "web-app", timeoutMs })
  const projectUrl = `${API}/projects/acme/web-app/`

  it("reads the name, the platform and the teams", async () => {
    server.use(
      http.get(projectUrl, () =>
        HttpResponse.json({
          id: "1",
          slug: "web-app",
          name: "Web App",
          platform: "javascript-react",
          teams: [{ id: "3", slug: "storefront", name: "Storefront" }],
        }),
      ),
    )
    expect(await read()).toEqual({
      id: "1",
      slug: "web-app",
      name: "Web App",
      platform: "javascript-react",
      teams: ["storefront"],
    })
  })

  it.each([
    ["a deleted project", 404, "not_found"],
    ["a project out of reach", 403, "forbidden"],
  ])("tells %s from an outage", async (_name, status, expected) => {
    server.use(http.get(projectUrl, () => HttpResponse.json({}, { status })))
    expect(await read()).toBe(expected)
  })

  it("does not follow the redirect of a project with a new slug", async () => {
    server.use(
      http.get(projectUrl, () =>
        HttpResponse.json(
          { slug: "shop" },
          { status: 302, headers: { Location: "https://example.com/shop/" } },
        ),
      ),
    )
    // A request to example.com would fail the test: msw has no handler for it.
    expect(await read()).toBe("not_found")
  })

  it("aborts a request that Sentry does not answer in the timeout", async () => {
    server.use(http.get(projectUrl, () => delay("infinite")))
    await expect(read(20)).rejects.toThrow()
  })

  it("throws on an outage, without the token in the message", async () => {
    server.use(
      http.get(projectUrl, () => HttpResponse.json({}, { status: 503 })),
    )
    await expect(read()).rejects.toThrow("Sentry project failed (503)")
  })
})

describe("listSentryProjects", () => {
  it("reads each page and tells when Sentry has more", async () => {
    server.use(
      http.get(`${API}/organizations/acme/projects/`, ({ request }) => {
        requests.push(new URL(request.url))
        const n = requests.length
        return HttpResponse.json(
          [{ id: String(n), slug: `project-${n}`, name: `Project ${n}` }],
          { headers: link(`100:${n}:0`, n !== 2) },
        )
      }),
    )
    expect(await listSentryProjects(access)).toEqual({
      projects: [
        { slug: "project-1", name: "Project 1" },
        { slug: "project-2", name: "Project 2" },
      ],
      truncated: false,
    })
    // The third request starts a list that does not end.
    const long = await listSentryProjects(access)
    expect(long.truncated).toBe(true)
    expect(long.projects).toHaveLength(10)
  })
})

describe("verifySentryAccess", () => {
  const verify = () =>
    verifySentryAccess({ apiToken: "token", organizationSlug: "acme" })
  const READ_SCOPES = ["event:read", "org:read", "project:read"]

  function sentry(input: { scopes?: string[]; regionUrl?: string }) {
    server.use(
      http.get("https://sentry.io/api/0/", () =>
        HttpResponse.json({
          version: "0",
          auth: { scopes: input.scopes ?? READ_SCOPES },
          user: null,
        }),
      ),
      http.get("https://sentry.io/api/0/organizations/acme/", () =>
        HttpResponse.json({
          id: "1",
          slug: "acme",
          links: {
            organizationUrl: "https://acme.sentry.io",
            regionUrl: input.regionUrl ?? "https://us.sentry.io",
          },
        }),
      ),
    )
  }

  it.each(["us.sentry.io", "de.sentry.io"])(
    "gives the host of the region: %s",
    async (apiHost) => {
      sentry({ regionUrl: `https://${apiHost}` })
      expect(await verify()).toEqual({
        ok: true,
        apiHost,
        organizationSlug: "acme",
      })
    },
  )

  it.each(["https://sentry.example.com", "https://us.sentry.io.example.com"])(
    "refuses a region that is not a Sentry host: %s",
    async (regionUrl) => {
      sentry({ regionUrl })
      expect(await verify()).toMatchObject({
        ok: false,
        error: expect.stringContaining("region"),
      })
    },
  )

  it("refuses a token that can write", async () => {
    sentry({ scopes: [...READ_SCOPES, "event:write"] })
    expect(await verify()).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^Remove .*: event:write\./),
    })
  })

  it("names the missing scopes", async () => {
    sentry({ scopes: ["org:read"] })
    expect(await verify()).toEqual({
      ok: false,
      error:
        "Give the integration these permissions: project:read, event:read.",
    })
  })

  it("gives a reason for a token that Sentry refuses", async () => {
    server.use(
      http.get("https://sentry.io/api/0/", () =>
        HttpResponse.json({ detail: "Invalid token" }, { status: 401 }),
      ),
    )
    expect(await verify()).toEqual({
      ok: false,
      error: "Sentry does not accept this token.",
    })
  })

  it("gives a reason for an organization that the token cannot read", async () => {
    sentry({})
    server.use(
      http.get("https://sentry.io/api/0/organizations/acme/", () =>
        HttpResponse.json({}, { status: 403 }),
      ),
    )
    expect(await verify()).toMatchObject({
      ok: false,
      error: expect.stringContaining("Check the organization slug"),
    })
  })
})
