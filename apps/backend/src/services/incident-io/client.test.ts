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
  incidentIoApiCatalogEntries,
  incidentIoApiCatalogTypes,
  incidentIoApiFollowUp,
  incidentIoApiIncident,
  incidentIoApiPostmortem,
} from "../../test/incident-io-fixture.js"
import {
  getIncidentIoPostmortemContent,
  IncidentIoUnauthorizedError,
  listIncidentIoCatalog,
  listIncidentIoFollowUps,
  listIncidentIoIncidents,
  listIncidentIoPostmortems,
  listIncidentIoSeverities,
  verifyIncidentIoApiKey,
} from "./client.js"

const API = "https://api.incident.io"
const apiKey = "inc_test_key"
const since = new Date("2026-09-28T12:00:00Z")
const requests: URL[] = []

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
afterEach(() => {
  vi.useRealTimers()
  server.resetHandlers()
  requests.length = 0
})
afterAll(() => server.close())

/** Serve one answer for each request of `path`; the last one repeats. */
function serve(path: string, ...answers: Array<() => Response>) {
  let index = 0
  server.use(
    http.get(`${API}${path}`, ({ request }) => {
      requests.push(new URL(request.url))
      expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`)
      const answer = answers[Math.min(index, answers.length - 1)]
      index += 1
      return answer?.() ?? HttpResponse.error()
    }),
  )
}
const json = (body: object) => () => HttpResponse.json(body)
const failure = (status: number, headers?: Record<string, string>) => () =>
  HttpResponse.json({ type: "error", errors: [] }, { status, headers })

const incidents = (rows: unknown[], after?: string) =>
  json({ incidents: rows, pagination_meta: { page_size: 250, after } })
const list = () =>
  listIncidentIoIncidents({ apiKey, severityId: "01SEV1", since })

describe("verifyIncidentIoApiKey", () => {
  const identity = (overrides: object = {}) =>
    json({
      identity: {
        name: "ctxpipe",
        dashboard_url: "https://app.incident.io/acme",
        roles: ["viewer", "catalog_viewer"],
        team_roles: [],
        teams: [],
        ...overrides,
      },
    })

  it("gives the organization of a key with the two read permissions", async () => {
    serve("/v1/identity", identity())
    expect(await verifyIncidentIoApiKey(apiKey)).toEqual({
      ok: true,
      organizationSlug: "acme",
    })
  })

  it("accepts a key that can read private incidents", async () => {
    serve(
      "/v1/identity",
      identity({ roles: ["viewer", "catalog_viewer", "global_access"] }),
    )
    expect((await verifyIncidentIoApiKey(apiKey)).ok).toBe(true)
  })

  it.each([
    ["a wrong key", failure(401), "does not accept this API key"],
    [
      "a missing permission",
      identity({ roles: ["viewer"] }),
      "does not have these permissions: View catalog",
    ],
    [
      "a permission that can write",
      identity({ roles: ["viewer", "catalog_viewer", "incident_editor"] }),
      "incident_editor. Create a key with only View data and View catalog",
    ],
    [
      "a team permission",
      identity({ team_roles: ["catalog_editor"] }),
      "catalog_editor",
    ],
    [
      "a dashboard on another host",
      identity({ dashboard_url: "https://example.com/acme" }),
      "did not give the organization",
    ],
  ])("refuses %s", async (_name, answer, message) => {
    serve("/v1/identity", answer)
    const access = await verifyIncidentIoApiKey(apiKey)
    expect(access).toEqual({
      ok: false,
      error: expect.stringContaining(message),
    })
  })
})

describe("listIncidentIoIncidents", () => {
  const fullPage = (page: number) =>
    Array.from({ length: 250 }, (_, index) =>
      incidentIoApiIncident({
        id: `01P${page}N${index}`,
        reference: `INC-${page * 1000 + index}`,
      }),
    )

  it("reads a severity with one request for each page of 250", async () => {
    serve(
      "/v2/incidents",
      incidents([incidentIoApiIncident()], "01INC1"),
      incidents([incidentIoApiIncident({ id: "01INC2", reference: "INC-2" })]),
    )
    expect((await list()).map((incident) => incident.reference)).toEqual([
      "INC-1",
      "INC-2",
    ])
    expect(requests).toHaveLength(2)
    const query = requests[1]?.searchParams
    expect(query?.get("severity[one_of]")).toBe("01SEV1")
    expect(query?.get("created_at[gte]")).toBe("2026-09-28")
    expect(query?.getAll("status_category[one_of]")).toEqual([
      "live",
      "learning",
      "paused",
      "closed",
    ])
    expect(query?.get("page_size")).toBe("250")
    expect(query?.get("after")).toBe("01INC1")
  })

  it("drops each incident that is not public before it reads the other fields", async () => {
    serve(
      "/v2/incidents",
      incidents([
        // Only its visibility is valid: a read of its fields would fail.
        { visibility: "private", reference: 7, name: "Secret breach" },
        { visibility: "a_new_value", name: "Secret too" },
        { name: "No visibility" },
        incidentIoApiIncident(),
      ]),
    )
    expect((await list()).map((incident) => incident.reference)).toEqual([
      "INC-1",
    ])
  })

  it("stops at the newest 500 incidents", async () => {
    let page = 0
    serve("/v2/incidents", () => {
      page += 1
      return incidents(fullPage(page), `01PAGE${page}`)()
    })
    const newest = await list()
    expect(newest).toHaveLength(500)
    expect(newest[0]?.reference).toBe("INC-1000")
    expect(requests).toHaveLength(2)
  })

  it("fails when a full page comes back before the limit", async () => {
    serve("/v2/incidents", incidents(fullPage(1), "01PAGE1"))
    await expect(list()).rejects.toThrow("same page cursor")
  })

  it("leaves out an incident of the first day that is older than the limit", async () => {
    serve(
      "/v2/incidents",
      incidents([
        incidentIoApiIncident({ created_at: "2026-09-28T12:00:00Z" }),
        incidentIoApiIncident({
          reference: "INC-0",
          created_at: "2026-09-28T11:59:59Z",
        }),
      ]),
    )
    expect((await list()).map((incident) => incident.reference)).toEqual([
      "INC-1",
    ])
  })

  it("gives no part of an answer that is not JSON", async () => {
    serve("/v2/incidents", () => new HttpResponse("Quiet breach {"))
    const error = await list().catch((caught: unknown) => caught as Error)
    expect(String(error)).toBe(
      "Error: incident.io /v2/incidents gave no valid JSON",
    )
    expect((error as Error).cause).toBeUndefined()
  })

  it("waits for Retry-After on a rate limit in the middle, and goes on", async () => {
    vi.useFakeTimers()
    serve(
      "/v2/incidents",
      incidents([incidentIoApiIncident()], "01INC1"),
      failure(429, { "retry-after": "7" }),
      incidents([incidentIoApiIncident({ reference: "INC-2" })]),
    )
    const read = list()
    await vi.waitFor(() => expect(requests).toHaveLength(2))
    await vi.advanceTimersByTimeAsync(6_000)
    expect(requests).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1_500)
    expect(await read).toHaveLength(2)
  })

  it.each([
    [
      "a later page fails",
      [incidents([incidentIoApiIncident()], "01A"), failure(500)],
      "failed (500)",
    ],
    [
      "a cursor comes back",
      [incidents([incidentIoApiIncident()], "01A")],
      "same page cursor",
    ],
    [
      "a full page has no paging data",
      [
        json({
          incidents: Array.from({ length: 250 }, () => ({
            visibility: "private",
          })),
        }),
      ],
      "no paging data",
    ],
  ])("fails when %s", async (_name, answers, message) => {
    serve("/v2/incidents", ...answers)
    await expect(list()).rejects.toThrow(message)
  })

  it("fails at the page cap", async () => {
    let page = 0
    serve("/v2/incidents", () => {
      page += 1
      return incidents([], `01PAGE${page}`)()
    })
    await expect(list()).rejects.toThrow("more than 40 pages")
  })

  it("names only the field in an error, never the text of the incident", async () => {
    serve(
      "/v2/incidents",
      incidents([
        incidentIoApiIncident({ reference: "../secret text", name: "Leaky" }),
      ]),
    )
    const error = await list().catch((caught: unknown) => String(caught))
    expect(error).toContain("incidents.reference")
    expect(error).not.toMatch(/secret text|Leaky|inc_test_key/)
  })
})

describe("the joined lists", () => {
  it("groups the follow-ups by incident and skips a deleted one", async () => {
    serve(
      "/v3/follow_ups",
      json({
        follow_ups: [
          incidentIoApiFollowUp(),
          incidentIoApiFollowUp({ status: "deleted", title: "Old" }),
        ],
        pagination_meta: { page_size: 250 },
      }),
    )
    const byIncident = await listIncidentIoFollowUps({ apiKey, since })
    expect(byIncident.get("01INC1")?.map(({ title }) => title)).toEqual([
      "Add a retry",
    ])
    expect(requests[0]?.searchParams.get("created_at[gte]")).toBe("2026-09-28")
  })

  it("stops the post-mortem list at the first page that is too old", async () => {
    serve(
      "/v1/postmortem_documents",
      json({
        postmortem_documents: [
          incidentIoApiPostmortem(),
          incidentIoApiPostmortem({
            id: "01OLD",
            created_at: "2026-01-01T00:00:00Z",
          }),
        ],
        pagination_meta: { page_size: 250, after: "01OLD" },
      }),
    )
    await listIncidentIoPostmortems({ apiKey, since })
    expect(requests).toHaveLength(1)
  })

  it("reads only the service and team types of the catalog", async () => {
    serve(
      "/v3/catalog_types",
      json({ catalog_types: incidentIoApiCatalogTypes }),
    )
    server.use(
      http.get(`${API}/v3/catalog_entries`, ({ request }) => {
        const type = new URL(request.url).searchParams.get("catalog_type_id")
        requests.push(new URL(request.url))
        return HttpResponse.json({
          catalog_entries: incidentIoApiCatalogEntries[type ?? ""],
          pagination_meta: { page_size: 250 },
        })
      }),
    )
    const catalog = await listIncidentIoCatalog(apiKey)
    expect(catalog.get("01SVC1")).toEqual({
      name: "Checkout API",
      kind: "service",
      attributes: [
        { name: "Repository", value: "https://github.com/acme/checkout-api" },
        { name: "Owner", value: "Payments, robin@example.com" },
      ],
    })
    expect(catalog.get("01TEAMENTRY1")?.kind).toBe("team")
    expect(requests).toHaveLength(3)
  })

  it("gives the severities, the most severe one first", async () => {
    serve(
      "/v1/severities",
      json({
        severities: [
          { id: "01SEV2", name: "Minor", rank: 1 },
          { id: "01SEV1", name: "Critical", rank: 3 },
        ],
      }),
    )
    expect(
      (await listIncidentIoSeverities(apiKey)).map(({ name }) => name),
    ).toEqual(["Critical", "Minor"])
  })
})

describe("getIncidentIoPostmortemContent", () => {
  const read = () =>
    getIncidentIoPostmortemContent({ apiKey, documentId: "01DOC1" })

  it.each([
    [402, "failed (402)"],
    [403, "failed (403)"],
  ])("gives the status %i with no document id", async (status, message) => {
    serve("/v1/postmortem_documents/01DOC1/content", failure(status))
    const error = await read().catch((caught: unknown) => String(caught))
    expect(error).toContain(message)
    expect(error).not.toContain("01DOC1")
  })

  it("tells a refused key from the other failures", async () => {
    serve("/v1/postmortem_documents/01DOC1/content", failure(401))
    await expect(read()).rejects.toBeInstanceOf(IncidentIoUnauthorizedError)
  })

  it("does not send the key to another host", async () => {
    let followed = false
    server.use(
      http.get("https://elsewhere.example/", () => {
        followed = true
        return HttpResponse.json({ markdown: "" })
      }),
    )
    serve("/v1/postmortem_documents/01DOC1/content", () =>
      HttpResponse.redirect("https://elsewhere.example/", 302),
    )
    await expect(read()).rejects.toThrow()
    expect(followed).toBe(false)
  })
})
