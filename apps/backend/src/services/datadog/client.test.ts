import { HttpResponse, http } from "msw"
import { afterEach, describe, expect, it, vi } from "vitest"

import { useMswServer } from "../../../test/msw.js"
import {
  type DatadogAccess,
  DatadogForbiddenError,
  DatadogListTooLongError,
  DatadogRateLimitedError,
  DatadogUnauthorizedError,
  getDatadogNotebook,
  listDatadogCatalog,
  listDatadogMonitors,
  listDatadogServices,
  listDatadogSlos,
  verifyDatadogAccess,
} from "./client.js"

const API = "https://api.us5.datadoghq.com"
const TOKEN = "ddsat_fixture_token"
const access: DatadogAccess = { site: "us5.datadoghq.com", accessToken: TOKEN }
const forbidden = () =>
  HttpResponse.json({ errors: ["Forbidden"] }, { status: 403 })

const server = useMswServer(
  http.get(`${API}/api/v2/validate_keys`, () =>
    HttpResponse.json({ status: "ok" }),
  ),
)

const monitor = (id: number) => ({
  id,
  name: `Monitor ${id}`,
  type: "query alert",
  query: "avg(last_5m):avg:system.load.1{*} > 5",
  message: "",
  tags: ["team:payments"],
  overall_state: "Alert",
  creator: { email: "person@example.com", name: "A Person" },
  options: { thresholds: { critical: 5 } },
})

/** The error of a call that must fail. */
async function errorOf(call: Promise<unknown>): Promise<Error> {
  const error = await call.then(
    () => null,
    (reason: unknown) => reason,
  )
  if (!(error instanceof Error)) throw new Error("The call did not fail")
  return error
}

/** Runs `call` while each wait ends at once, and gives the waits. */
async function withoutWaits<T>(call: () => Promise<T>) {
  const waits: number[] = []
  const real = globalThis.setTimeout
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    run: () => void,
    ms?: number,
  ) => {
    if ((ms ?? 0) >= 1_000) waits.push(ms ?? 0)
    return real(run, (ms ?? 0) >= 1_000 ? 0 : ms)
  }) as typeof setTimeout)
  return { result: await call(), waits }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("Datadog lists", () => {
  it("reads the monitors page by page to an empty page, one request for each page", async () => {
    const pages: Array<string | null> = []
    server.use(
      http.get(`${API}/api/v1/monitor`, ({ request }) => {
        const { searchParams } = new URL(request.url)
        expect(request.headers.get("authorization")).toBe(`Bearer ${TOKEN}`)
        expect(searchParams.get("monitor_tags")).toBe("team:payments")
        expect(searchParams.get("page_size")).toBe("200")
        pages.push(searchParams.get("page"))
        const page = Number(searchParams.get("page"))
        return HttpResponse.json(
          Array.from({ length: [200, 3][page] ?? 0 }, (_, i) =>
            monitor(page * 200 + i + 1),
          ),
        )
      }),
    )

    const monitors = await listDatadogMonitors(access, "team:payments")

    expect(monitors).toHaveLength(203)
    expect(pages).toEqual(["0", "1", "2"])
    // No state and no person leaves the client.
    expect(JSON.stringify(monitors)).not.toMatch(/Alert|person@example/)
  })

  it("reads an empty list with one request", async () => {
    let requests = 0
    server.use(
      http.get(`${API}/api/v1/slo`, () => {
        requests += 1
        return HttpResponse.json({
          data: [],
          metadata: { page: { total_filtered_count: 0 } },
        })
      }),
    )
    expect(await listDatadogSlos(access, "team:none")).toEqual([])
    expect(requests).toBe(1)
  })

  it("does not take a short page as the end when Datadog has more items", async () => {
    const slo = (id: number) => ({
      id: `slo-${id}`,
      name: `SLO ${id}`,
      type: "monitor",
      thresholds: [],
    })
    const answer = (sizes: number[]) =>
      http.get(`${API}/api/v1/slo`, ({ request }) => {
        const offset = Number(new URL(request.url).searchParams.get("offset"))
        const size = offset === 0 ? sizes[0] : offset === 50 ? sizes[1] : 0
        return HttpResponse.json({
          data: Array.from({ length: size ?? 0 }, (_, i) => slo(offset + i)),
          metadata: { page: { total_filtered_count: 80 } },
        })
      })
    server.use(answer([50, 30]))
    expect(await listDatadogSlos(access, "team:payments")).toHaveLength(80)
    server.use(answer([50, 0]))
    expect(
      (await errorOf(listDatadogSlos(access, "team:payments"))).message,
    ).toBe("Datadog ended the list of SLOs too early")
  })

  it("fails on an answer with no list, which is not an empty list", async () => {
    server.use(
      http.get(`${API}/api/v1/slo`, () => HttpResponse.json({ data: null })),
      http.get(`${API}/api/v2/catalog/entity`, () => HttpResponse.json({})),
    )
    await errorOf(listDatadogSlos(access, "team:payments"))
    await errorOf(listDatadogServices(access, { owner: "payments" }))
  })

  it("fails when the pages moved during the read, so that an item can be missing", async () => {
    server.use(
      http.get(`${API}/api/v1/monitor`, ({ request }) => {
        const page = Number(new URL(request.url).searchParams.get("page"))
        return HttpResponse.json(
          [
            [monitor(1), monitor(2)],
            [monitor(2), monitor(4)],
          ][page] ?? [],
        )
      }),
    )
    expect(
      (await errorOf(listDatadogMonitors(access, "team:payments"))).message,
    ).toBe("Datadog gave one of the monitors two times")
  })

  it("fails on a page that comes back again, and on a list that is too large", async () => {
    server.use(
      http.get(`${API}/api/v1/monitor`, () => HttpResponse.json([monitor(1)])),
    )
    expect(
      (await errorOf(listDatadogMonitors(access, "team:payments"))).message,
    ).toBe("Datadog gave one of the monitors two times")

    server.use(
      http.get(`${API}/api/v1/monitor`, ({ request }) => {
        const page = Number(new URL(request.url).searchParams.get("page"))
        return HttpResponse.json(
          Array.from({ length: 200 }, (_, i) => ({
            ...monitor(page * 200 + i + 1),
            message: "x".repeat(60_000),
          })),
        )
      }),
    )
    expect(
      await errorOf(listDatadogMonitors(access, "team:payments")),
    ).toBeInstanceOf(DatadogListTooLongError)
  })

  it("joins each service with its included definition", async () => {
    server.use(
      http.get(`${API}/api/v2/catalog/entity`, ({ request }) => {
        const { searchParams } = new URL(request.url)
        if (searchParams.get("page[offset]") === "1")
          return HttpResponse.json({ data: [], meta: { count: 1 } })
        expect(Object.fromEntries(searchParams)).toEqual({
          "filter[kind]": "service",
          "filter[owner]": "payments",
          include: "schema",
          "page[limit]": "100",
          "page[offset]": "0",
        })
        return HttpResponse.json({
          data: [
            {
              id: "entity-1",
              type: "entity",
              attributes: {
                kind: "service",
                name: "checkout",
                namespace: "default",
                owner: "payments",
                tags: ["env:prod"],
              },
              relationships: { schema: { data: { id: "s1", type: "schema" } } },
            },
          ],
          included: [
            {
              id: "s1",
              type: "schema",
              attributes: {
                schema: {
                  apiVersion: "v3",
                  kind: "service",
                  metadata: {
                    name: "checkout",
                    additionalOwners: [{ name: "platform", type: "operator" }],
                  },
                  spec: { tier: "1", languages: ["go"] },
                  datadog: {
                    codeLocations: [
                      {
                        repositoryURL: "https://github.com/acme/shop.git",
                        paths: ["services/checkout/**"],
                      },
                    ],
                  },
                },
              },
            },
          ],
          meta: { count: 1, includeCount: 1 },
        })
      }),
    )
    expect(await listDatadogServices(access, { owner: "payments" })).toEqual([
      expect.objectContaining({
        name: "checkout",
        owners: ["payments", "platform"],
        tier: "1",
        languages: ["go"],
        code: [
          {
            repository: "https://github.com/acme/shop.git",
            paths: ["services/checkout/**"],
          },
        ],
      }),
    ])
  })
})

describe("Datadog refusals", () => {
  it("tells a missing scope from a token that does not work", async () => {
    server.use(http.get(`${API}/api/v1/monitor`, forbidden))
    const missing = await errorOf(listDatadogMonitors(access, "team:payments"))
    expect(missing).toBeInstanceOf(DatadogForbiddenError)
    expect(missing).toMatchObject({ scope: "monitors_read" })

    server.use(http.get(`${API}/api/v2/validate_keys`, forbidden))
    expect(
      await errorOf(listDatadogMonitors(access, "team:payments")),
    ).toBeInstanceOf(DatadogUnauthorizedError)
  })

  it("does not call the token refused when the token check itself fails", async () => {
    server.use(
      http.get(`${API}/api/v1/monitor`, forbidden),
      http.get(
        `${API}/api/v2/validate_keys`,
        () => new HttpResponse(null, { status: 503 }),
      ),
    )
    const error = await errorOf(listDatadogMonitors(access, "team:payments"))
    expect(error).not.toBeInstanceOf(DatadogUnauthorizedError)
    expect(error.message).toBe("The Datadog token check failed (503)")
  })

  it("waits for the reset of a rate limit in the middle of a list, then goes on", async () => {
    let limited = 0
    server.use(
      http.get(`${API}/api/v1/monitor`, ({ request }) => {
        const page = Number(new URL(request.url).searchParams.get("page"))
        if (page === 1 && limited === 0) {
          limited += 1
          return HttpResponse.json(
            { errors: ["Rate limited"] },
            { status: 429, headers: { "x-ratelimit-reset": "7" } },
          )
        }
        return HttpResponse.json(page < 2 ? [monitor(page + 1)] : [])
      }),
    )
    const { result, waits } = await withoutWaits(() =>
      listDatadogMonitors(access, "team:payments"),
    )
    expect(result.map(({ id }) => id)).toEqual(["1", "2"])
    expect(waits.filter((ms) => ms !== 30_000)).toEqual([7_000])
  })

  it("stops after five limited requests, and an admin request waits at most ten seconds", async () => {
    let requests = 0
    server.use(
      http.all(`${API}/*`, () => {
        requests += 1
        return HttpResponse.json(
          {},
          { status: 429, headers: { "x-ratelimit-reset": "30" } },
        )
      }),
    )
    const { result } = await withoutWaits(() =>
      errorOf(listDatadogMonitors(access, "team:payments")),
    )
    expect(result).toBeInstanceOf(DatadogRateLimitedError)
    expect(requests).toBe(5)

    requests = 0
    expect(await verifyDatadogAccess(access)).toEqual({
      ok: false,
      error:
        "Datadog limits the requests of your organization now. Try again in a minute.",
    })
    expect(requests).toBe(1)
  })

  it("puts no text of the answer, no URL, and no token into an error", async () => {
    const secret = "vendor-text-jo@example.com"
    for (const answer of [
      () => HttpResponse.text(`<html>${secret}`, { status: 200 }),
      () => HttpResponse.json([{ id: secret, type: secret }]),
      () => HttpResponse.json({ errors: [secret] }, { status: 500 }),
    ]) {
      server.use(http.get(`${API}/api/v1/monitor`, answer))
      const error = await errorOf(listDatadogMonitors(access, "team:payments"))
      expect(`${error.stack} ${String(error.cause)}`).not.toMatch(
        /vendor-text|ddsat_|https:\/\/api/,
      )
    }
  })

  it("follows no redirect, so the token stays on Datadog", async () => {
    let followed = false
    server.use(
      http.get(`${API}/api/v1/notebooks/42`, () =>
        HttpResponse.redirect("https://evil.example/steal", 302),
      ),
      http.get("https://evil.example/steal", () => {
        followed = true
        return HttpResponse.json({})
      }),
    )
    await errorOf(getDatadogNotebook(access, 42))
    expect(followed).toBe(false)
  })
})

describe("verifyDatadogAccess", () => {
  const content = (refused: string[] = []) =>
    [
      ["apm_service_catalog_read", "/api/v2/catalog/entity"],
      ["monitors_read", "/api/v1/monitor"],
      ["slos_read", "/api/v1/slo"],
      ["notebooks_read", "/api/v1/notebooks"],
    ].map(([scope = "", path]) =>
      http.get(`${API}${path}`, () =>
        refused.includes(scope) ? forbidden() : HttpResponse.json([]),
      ),
    )
  const user = http.get(`${API}/api/v2/current_user`, () =>
    HttpResponse.json({
      data: {
        id: "u1",
        type: "users",
        attributes: { email: "person@example.com" },
        relationships: { org: { data: { id: "org-1", type: "orgs" } } },
      },
      included: [
        {
          id: "org-1",
          type: "orgs",
          attributes: { name: "Acme Observability" },
        },
      ],
    }),
  )

  it("gives the Datadog organization of a good token", async () => {
    server.use(user, ...content())
    expect(await verifyDatadogAccess(access)).toEqual({
      ok: true,
      organization: { id: "org-1", name: "Acme Observability" },
    })
  })

  it("names each scope that is missing", async () => {
    server.use(user, ...content(["slos_read", "notebooks_read"]))
    expect(await verifyDatadogAccess(access)).toEqual({
      ok: false,
      error: expect.stringMatching(/: slos_read, notebooks_read\.$/),
    })
  })

  it("refuses a wrong token or a wrong site", async () => {
    server.use(http.get(`${API}/api/v2/validate_keys`, forbidden))
    expect(await verifyDatadogAccess(access)).toEqual({
      ok: false,
      error:
        "Datadog does not accept this access token on this site. Check the site and the token.",
    })
  })
})

describe("listDatadogCatalog", () => {
  it("lists owners, services, and notebooks for the picker, up to 1,000 of each", async () => {
    const entity = (name: string, owner: string | null) => ({
      id: name,
      attributes: { kind: "service", name, owner },
    })
    server.use(
      http.get(`${API}/api/v2/catalog/entity`, () =>
        HttpResponse.json({
          data: [
            entity("web", "Payments"),
            entity("api", "payments"),
            entity("a name, with a comma", null),
          ],
        }),
      ),
      http.get(`${API}/api/v1/notebooks`, ({ request }) => {
        const { searchParams } = new URL(request.url)
        expect(searchParams.get("include_cells")).toBe("false")
        const start = Number(searchParams.get("start"))
        return HttpResponse.json({
          data: Array.from({ length: 100 }, (_, i) => ({
            id: start + i + 1,
            attributes: { name: `Runbook ${start + i + 1}` },
          })),
        })
      }),
    )
    const catalog = await listDatadogCatalog(access)
    expect(catalog.teams).toEqual(["payments"])
    expect(catalog.services).toEqual(["api", "web"])
    expect(catalog.notebooks).toHaveLength(1_000)
  })

  it("gives empty lists for an empty account", async () => {
    server.use(
      http.get(`${API}/api/v2/catalog/entity`, () =>
        HttpResponse.json({ data: [], meta: { count: 0 } }),
      ),
      http.get(`${API}/api/v1/notebooks`, () =>
        HttpResponse.json({ data: [] }),
      ),
    )
    expect(await listDatadogCatalog(access)).toEqual({
      teams: [],
      services: [],
      notebooks: [],
    })
  })
})
