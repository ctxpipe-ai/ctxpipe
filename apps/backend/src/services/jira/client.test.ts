import { syncBuiltinESMExports } from "node:module"

import { HttpResponse, http } from "msw"
import { afterEach, describe, expect, it, vi } from "vitest"

import { advanceTimersAndNetwork } from "../../../../../shared/msw-fake-timers.js"
import { useMswServer } from "../../../test/msw.js"
import { jiraIssue } from "../../test/jira-issue.js"
import { createConnectorAssetBudget } from "../connectors/assets.js"
import {
  downloadJiraAttachment,
  getJiraIssues,
  getJiraProject,
  type JiraApi,
  JiraUnauthorizedError,
  listJiraCustomFields,
  listJiraProjectIssues,
  listJiraProjects,
  readJiraSiteUrl,
} from "./client.js"

const API = "https://api.atlassian.com/ex/jira/cloud-1"
const REST = `${API}/rest/api/3`
const server = useMswServer()
afterEach(() => {
  vi.useRealTimers()
})

function api(overrides: Partial<JiraApi> = {}): JiraApi {
  return {
    baseUrl: API,
    token: () => "token-1",
    reloadToken: async () => false,
    ...overrides,
  }
}
const fields = { sprintId: "customfield_10020", names: new Map() }

async function readAll(jira = api()) {
  const pages = []
  for await (const page of listJiraProjectIssues({
    api: jira,
    projectId: "10000",
    fields,
    customFields: ["customfield_10031"],
  }))
    pages.push(page)
  return pages
}
const page = (count: number, start = 0) =>
  Array.from({ length: count }, (_, index) =>
    jiraIssue(
      { comment: { total: 0, comments: [] } },
      { id: `${start + index + 1}`, key: `ENG-${start + index + 1}` },
    ),
  )

it("gives a network failure without its cause, which can name the site", async () => {
  server.use(http.get(`${REST}/serverInfo`, () => HttpResponse.error()))
  const error: unknown = await readJiraSiteUrl(api()).catch(
    (caught: unknown) => caught,
  )
  expect(error).toMatchObject({
    message: expect.stringMatching(/^Jira did not answer \([\w ]+\)$/),
  })
  expect((error as Error).cause).toBeUndefined()
})

describe("Jira issue search", () => {
  it("reads a project in pages of 100, newest first, with only the needed fields", async () => {
    const bodies: Array<Record<string, unknown>> = []
    server.use(
      http.post(`${REST}/search/jql`, async ({ request }) => {
        expect(request.headers.get("authorization")).toBe("Bearer token-1")
        const body = (await request.json()) as Record<string, unknown>
        bodies.push(body)
        return HttpResponse.json(
          body.nextPageToken
            ? { issues: page(1, 100) }
            : { issues: page(100), nextPageToken: "p2" },
        )
      }),
    )
    const pages = await readAll()
    expect(pages.map((issues) => issues.length)).toEqual([100, 1])
    expect(bodies[0]).toMatchObject({
      jql: "project = 10000 ORDER BY created DESC, key DESC",
      maxResults: 100,
    })
    expect(bodies[0]?.fields).toEqual(
      expect.arrayContaining([
        "summary",
        "comment",
        "security",
        "issuerestriction",
        "customfield_10020",
        "customfield_10031",
      ]),
    )
    // A person has more fields than the display name; they never get in.
    expect(JSON.stringify(pages)).not.toContain("emailAddress")
  })

  it("leaves out an issue that is restricted to a role, and keeps one with an empty restriction", async () => {
    const issues = [
      jiraIssue(
        { issuerestriction: { issuerestrictions: {}, shouldDisplay: true } },
        { id: "1", key: "ENG-1" },
      ),
      jiraIssue(
        {
          issuerestriction: {
            issuerestrictions: { projectrole: [{ restrictionValue: "10002" }] },
            shouldDisplay: true,
          },
        },
        { id: "2", key: "ENG-2" },
      ),
      jiraIssue(
        { issuerestriction: { projectrole: [{ restrictionValue: "10002" }] } },
        { id: "3", key: "ENG-3" },
      ),
    ]
    server.use(
      http.post(`${REST}/search/jql`, () => HttpResponse.json({ issues })),
      http.post(`${REST}/issue/bulkfetch`, () => HttpResponse.json({ issues })),
    )
    const keys = (pages: Array<Array<{ key: string }>>) =>
      pages.flat().map((issue) => issue.key)
    expect(keys(await readAll())).toEqual(["ENG-1"])
    const bulk = []
    for await (const read of getJiraIssues({
      api: api(),
      issueIds: ["1", "2", "3"],
      fields,
      customFields: [],
    }))
      bulk.push(read)
    expect(keys(bulk)).toEqual(["ENG-1"])
  })

  it("leaves out an issue with a security level, also in a bulk read", async () => {
    const issues = [
      jiraIssue(),
      jiraIssue({ security: { id: "1" } }, { id: "2", key: "ENG-13" }),
    ]
    server.use(
      http.post(`${REST}/search/jql`, () => HttpResponse.json({ issues })),
      http.post(`${REST}/issue/bulkfetch`, () => HttpResponse.json({ issues })),
    )
    expect((await readAll()).flat().map((issue) => issue.key)).toEqual([
      "ENG-12",
    ])
    const read = []
    for await (const issues of getJiraIssues({
      api: api(),
      issueIds: ["10001", "2"],
      fields,
      customFields: [],
    }))
      read.push(...issues)
    expect(read.map((issue) => issue.key)).toEqual(["ENG-12"])
  })

  it("reads all comments of the cut issues of a page in one request", async () => {
    const requests: string[] = []
    const comments = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, index) => ({
        id: `${from + index}`,
        body: null,
      }))
    server.use(
      http.post(`${REST}/search/jql`, () => {
        requests.push("search")
        return HttpResponse.json({
          issues: [
            jiraIssue({ comment: { total: 30, comments: comments(0, 20) } }),
            jiraIssue(
              { comment: { total: 150, comments: comments(0, 20) } },
              { id: "2", key: "ENG-13" },
            ),
            ...page(1, 50),
          ],
        })
      }),
      http.post(`${REST}/issue/bulkfetch`, async ({ request }) => {
        const body = (await request.json()) as { issueIdsOrKeys: string[] }
        requests.push(`bulk:${body.issueIdsOrKeys.join(",")}`)
        return HttpResponse.json({
          issues: [
            jiraIssue({ comment: { total: 30, comments: comments(0, 30) } }),
            jiraIssue(
              { comment: { total: 150, comments: comments(0, 100) } },
              { id: "2", key: "ENG-13" },
            ),
          ],
        })
      }),
      http.get(`${REST}/issue/2/comment`, ({ request }) => {
        const at = Number(new URL(request.url).searchParams.get("startAt"))
        requests.push(`comments:${at}`)
        return HttpResponse.json({
          total: 150,
          comments: comments(at, Math.min(150, at + 100)),
        })
      }),
    )
    const [issues = []] = await readAll()
    expect(
      issues.map((issue) => issue.fields.comment?.comments.length),
    ).toEqual([30, 150, 0])
    expect(requests).toEqual([
      "search",
      "bulk:10001,2",
      "comments:0",
      "comments:100",
    ])
  })

  it("stops when Jira gives the same page token again", async () => {
    server.use(
      http.post(`${REST}/search/jql`, () =>
        HttpResponse.json({ issues: page(1), nextPageToken: "same" }),
      ),
    )
    await expect(readAll()).rejects.toThrow("same page token")
  })
})

describe("Jira requests", () => {
  it("waits for a rate limit and sends the same request again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] })
    let calls = 0
    server.use(
      http.get(`${REST}/serverInfo`, () => {
        calls += 1
        return calls === 1
          ? new HttpResponse(null, {
              status: 429,
              headers: { "retry-after": "1800" },
            })
          : HttpResponse.json({ baseUrl: "https://acme.atlassian.net" })
      }),
    )
    const read = readJiraSiteUrl(api())
    await vi.waitFor(() => expect(calls).toBe(1))
    await advanceTimersAndNetwork({ vi, server }, 1_799_000, 60_000)
    expect(calls).toBe(1)
    await advanceTimersAndNetwork({ vi, server }, 2_000)
    expect(await read).toBe("https://acme.atlassian.net")
  })

  it("does not wait longer than a browser request can", async () => {
    server.use(
      http.get(
        `${REST}/serverInfo`,
        () =>
          new HttpResponse("Summary of a private issue", {
            status: 429,
            headers: { "retry-after": "1800" },
          }),
      ),
    )
    // The error has the status only, not the answer text.
    await expect(readJiraSiteUrl(api({ maxWaitMs: 10_000 }))).rejects.toThrow(
      /^Jira site read failed \(429\)$/,
    )
  })

  it("reads the token again after a 401, and gives up when it is the same", async () => {
    let token = "old"
    server.use(
      http.get(`${REST}/serverInfo`, ({ request }) =>
        request.headers.get("authorization") === "Bearer new"
          ? HttpResponse.json({ baseUrl: "https://acme.atlassian.net" })
          : new HttpResponse(null, { status: 401 }),
      ),
    )
    const reload = async () => {
      const changed = token !== "new"
      token = "new"
      return changed
    }
    expect(
      await readJiraSiteUrl(api({ token: () => token, reloadToken: reload })),
    ).toBe("https://acme.atlassian.net")
    await expect(readJiraSiteUrl(api())).rejects.toThrow(JiraUnauthorizedError)
  })

  it("does not follow a redirect with the token", async () => {
    server.use(
      http.get(
        `${REST}/serverInfo`,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: { location: "https://evil.example.com/" },
          }),
      ),
    )
    await expect(readJiraSiteUrl(api())).rejects.toThrow()
  })
})

describe("Jira catalog", () => {
  it("gives the projects without the service projects, and the custom fields without the sprint", async () => {
    server.use(
      http.get(`${REST}/project/search`, ({ request }) => {
        const at = Number(new URL(request.url).searchParams.get("startAt"))
        return HttpResponse.json(
          at === 0
            ? {
                isLast: false,
                values: [
                  { id: "1", key: "ENG", name: "Engineering" },
                  {
                    id: "2",
                    key: "HELP",
                    name: "Help desk",
                    projectTypeKey: "service_desk",
                  },
                ],
              }
            : {
                isLast: true,
                values: [{ id: "3", key: "OPS", name: "Operations" }],
              },
        )
      }),
      http.get(`${REST}/field`, () =>
        HttpResponse.json([
          { id: "summary", name: "Summary", custom: false },
          {
            id: "customfield_10020",
            name: "Sprint",
            custom: true,
            schema: { custom: "com.pyxis.greenhopper.jira:gh-sprint" },
          },
          { id: "customfield_10031", name: "Severity", custom: true },
        ]),
      ),
    )
    expect(await listJiraProjects(api())).toEqual([
      { key: "ENG", name: "Engineering" },
      { key: "OPS", name: "Operations" },
    ])
    expect(await listJiraCustomFields(api())).toEqual([
      { id: "customfield_10031", name: "Severity" },
    ])
  })

  it("tells a project that the app cannot read", async () => {
    server.use(
      http.get(
        `${REST}/project/ENG`,
        () => new HttpResponse(null, { status: 404 }),
      ),
    )
    expect(await getJiraProject(api(), "ENG")).toBe("not_found")
  })
})

describe("Jira attachment", () => {
  it("sends the token to the API host only, not to the media host of the redirect", async () => {
    // The download imports https.request by name: give it the msw copy. The
    // hosts are public IP addresses, so that no DNS server has a part in it.
    syncBuiltinESMExports()
    const apiHost = "https://[2600::1]"
    const mediaUrl = "https://[2600::2]/file/501"
    const requests: Array<[string, string | null]> = []
    server.use(
      http.get(/^https:\/\/\[2600::[12]\]\//, ({ request }) => {
        requests.push([request.url, request.headers.get("authorization")])
        return request.url.startsWith(apiHost)
          ? new HttpResponse(null, {
              status: 303,
              headers: { location: mediaUrl },
            })
          : HttpResponse.text("hello")
      }),
    )
    const result = await downloadJiraAttachment({
      api: api({ baseUrl: apiHost }),
      attachment: { id: "501", filename: "notes.txt" },
      budget: createConnectorAssetBudget(),
    })
    expect(result.status).toBe("downloaded")
    expect(requests).toEqual([
      [`${apiHost}/rest/api/3/attachment/content/501`, "Bearer token-1"],
      [mediaUrl, null],
    ])
  })
})
