import { randomBytes } from "node:crypto"

import { HttpResponse, http } from "msw"
import { afterEach, describe, expect, it, vi } from "vitest"

import { breakScrubber } from "../../../test/broken-scrubber.js"
import { useMswServer } from "../../../test/msw.js"
import { renderSourceFile } from "../../domain/workspace-sources/source-file-text.js"
import {
  getSnykProjectIgnores,
  getSnykProjects,
  listSnykIgnoredIssues,
  listSnykIgnorePolicies,
  listSnykOrganizations,
  listSnykProjects,
  SnykForbiddenError,
  SnykListTooLongError,
  SnykRateLimitedError,
  SnykReadError,
  SnykUnauthorizedError,
  verifySnykAccess,
} from "./client.js"

const TOKEN = "snyk-token-fixture"
const ORG = "0a000000-0000-4000-8000-00000000000a"
const PROJECT = "0b000000-0000-4000-8000-000000000001"
const API = "https://api.eu.snyk.io"
const access = { region: "SNYK-EU-01" as const, apiToken: TOKEN }
/** A text that no error can hold. */
const VENDOR_TEXT = "vendor text with SNYK-JS-OPEN-1"

const server = useMswServer()

const organization = {
  id: ORG,
  type: "org",
  attributes: { name: "Acme", slug: "acme", is_personal: false },
}
const project = (id = PROJECT, name = "acme/web:package.json") => ({
  id,
  type: "project",
  attributes: {
    name,
    type: "npm",
    origin: "github",
    status: "active",
    created: "2026-01-01T00:00:00Z",
    target_file: "package.json",
    target_reference: "main",
    read_only: false,
    settings: {},
  },
})
const issue = (
  attributes: Record<string, unknown> = {},
  scanItem = PROJECT,
) => ({
  id: "0c000000-0000-4000-8000-000000000001",
  type: "issue",
  attributes: {
    key: "SNYK-JS-LODASH-590103:lodash:4.17.15",
    title: "Prototype Pollution",
    type: "package_vulnerability",
    status: "open",
    ignored: true,
    effective_severity_level: "high",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...attributes,
  },
  relationships: {
    organization: { data: { id: ORG, type: "organization" } },
    scan_item: { data: { id: scanItem, type: "project" } },
  },
})
const vendorError = (status: number, headers: Record<string, string> = {}) =>
  HttpResponse.json({ errors: [{ detail: VENDOR_TEXT }] }, { status, headers })

/** The error of a rejected promise. */
const errorOf = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("The promise did not reject")
    },
    (error: Error) => error,
  )

afterEach(() => {
  vi.useRealTimers()
})

describe("Snyk client: requests", () => {
  it("sends the token to the host of the region, with a version, and follows the cursor on that host", async () => {
    const requests: URL[] = []
    server.use(
      http.get(`${API}/rest/orgs`, ({ request }) => {
        const url = new URL(request.url)
        requests.push(url)
        expect(request.headers.get("authorization")).toBe(`token ${TOKEN}`)
        return url.searchParams.has("starting_after")
          ? HttpResponse.json({
              data: [{ ...organization, id: "second" }],
              links: {},
            })
          : HttpResponse.json({
              data: [organization],
              // The host of a next link never gets the token.
              links: {
                next: "https://evil.test/rest/orgs?version=x&starting_after=v1.abc%3D",
              },
            })
      }),
    )

    expect((await listSnykOrganizations(access)).items).toEqual([
      { id: ORG, name: "Acme" },
      { id: "second", name: "Acme" },
    ])
    expect(requests.map((url) => url.searchParams.get("version"))).toEqual([
      "2026-03-25",
      "2026-03-25",
    ])
    expect(requests.map((url) => url.searchParams.get("limit"))).toEqual([
      "100",
      "100",
    ])
    expect(requests[1]?.searchParams.get("starting_after")).toBe("v1.abc=")
  })

  it("reads 100 projects with their target and counts in one request", async () => {
    const requests: URL[] = []
    server.use(
      http.get(`${API}/rest/orgs/${ORG}/projects`, ({ request }) => {
        requests.push(new URL(request.url))
        return HttpResponse.json({
          data: [
            {
              ...project(),
              meta: {
                latest_issue_counts: {
                  critical: 0,
                  high: 2,
                  medium: 0,
                  low: 7,
                },
              },
              relationships: {
                target: {
                  data: {
                    id: "t",
                    type: "target",
                    attributes: {
                      display_name: "acme/web",
                      url: "http://github.com/acme/web.git",
                    },
                  },
                },
              },
            },
          ],
        })
      }),
    )
    const ids = Array.from({ length: 101 }, (_, i) => `id-${i}`)

    const projects = await getSnykProjects(access, ORG, ids)

    expect(requests).toHaveLength(2)
    expect(requests[0]?.searchParams.get("ids")).toBe(
      ids.slice(0, 100).join(","),
    )
    expect(requests[0]?.searchParams.get("expand")).toBe("target")
    expect(projects.get(PROJECT)).toMatchObject({
      name: "acme/web:package.json",
      targetName: "acme/web",
      targetFile: "package.json",
      issueCounts: { critical: 0, high: 2, medium: 0, low: 7 },
    })
  })

  it("asks only for the ignored open issues of the project, and drops each other issue of the answer", async () => {
    let search = new URLSearchParams()
    server.use(
      http.get(`${API}/rest/orgs/${ORG}/issues`, ({ request }) => {
        search = new URL(request.url).searchParams
        return HttpResponse.json({
          data: [
            issue(),
            issue({ key: "SNYK-JS-OPEN-1", ignored: false }),
            issue({ key: "SNYK-JS-FIXED-1", status: "resolved" }),
            issue({ key: "secret-1", type: "secrets" }),
            issue({ key: "SNYK-JS-OTHER-1" }, ORG),
          ],
        })
      }),
    )

    const issues = await listSnykIgnoredIssues(access, ORG, PROJECT)

    expect(Object.fromEntries(search)).toMatchObject({
      "scan_item.id": PROJECT,
      "scan_item.type": "project",
      ignored: "true",
      status: "open",
    })
    expect(issues.map(({ key }) => key)).toEqual([
      "SNYK-JS-LODASH-590103:lodash:4.17.15",
    ])
  })

  it("says that an issue has no fix only when Snyk says so for each place", async () => {
    const none = { is_upgradeable: false, is_patchable: false }
    const cases = {
      "no-fix": [none, { ...none, is_fixable_snyk: false }],
      upgrade: [none, { ...none, is_upgradeable: true }],
      patch: [{ ...none, is_patchable: true }],
      "snyk-fix": [{ ...none, is_fixable_snyk: true }],
      unknown: [none, {}],
      "no-place": [],
    }
    server.use(
      http.get(`${API}/rest/orgs/${ORG}/issues`, () =>
        HttpResponse.json({
          data: Object.entries(cases).map(([key, places]) =>
            issue({
              key,
              coordinates: places.map((place) => ({
                ...place,
                representations: [],
              })),
            }),
          ),
        }),
      ),
    )
    const issues = await listSnykIgnoredIssues(access, ORG, PROJECT)
    expect(issues.filter(({ noFix }) => noFix).map(({ key }) => key)).toEqual([
      "no-fix",
    ])
  })

  it("asks only for the policies that are in force, and drops the others", async () => {
    let review: string | null = null
    const policy = (state: string, over: Record<string, unknown> = {}) => ({
      id: state,
      type: "policy",
      attributes: {
        name: state,
        action_type: "ignore",
        action: { data: { ignore_type: "wont-fix", reason: state } },
        conditions_group: {
          logical_operator: "and",
          conditions: [
            {
              field: "snyk/asset/finding/v1",
              operator: "includes",
              value: "asset-1",
            },
          ],
        },
        created_at: "2026-01-01T00:00:00Z",
        created_by: { id: "u", name: "Ada", email: "ada@example.com" },
        review: state,
        ...over,
      },
    })
    const finding = {
      field: "snyk/asset/finding/v1",
      operator: "includes",
      value: "asset-1",
    }
    const conditions = (...list: unknown[]) => ({
      conditions_group: { logical_operator: "and", conditions: list },
    })
    server.use(
      http.get(`${API}/rest/orgs/${ORG}/policies`, ({ request }) => {
        review = new URL(request.url).searchParams.get("review")
        return HttpResponse.json({
          data: [
            ...["approved", "pending", "rejected", "not-required"].map(
              (state) => policy(state),
            ),
            // Forms whose meaning ctxpipe does not know.
            policy("approved", { action_type: "severity-override" }),
            policy(
              "approved",
              conditions({ ...finding, operator: "excludes" }),
            ),
            policy("approved", conditions({ ...finding, field: "snyk-id" })),
            policy("approved", conditions(finding, { ...finding, field: "x" })),
            policy("approved", conditions()),
          ],
        })
      }),
    )

    const policies = await listSnykIgnorePolicies(access, ORG)

    expect(review).toBe("approved,not-required")
    expect([...policies.keys()]).toEqual(["asset-1"])
    expect(policies.get("asset-1")?.map(({ reason }) => reason)).toEqual([
      "approved",
      "not-required",
    ])
    expect(JSON.stringify([...policies])).not.toContain("example.com")
  })

  it("reads the v1 ignores with only the last package of the dependency path, and without the email address, and the user id", async () => {
    server.use(
      http.get(`${API}/v1/org/${ORG}/project/${PROJECT}/ignores`, () =>
        HttpResponse.json({
          "npm:hoek:20180212": [
            {
              "*": {
                reason: "Not used",
                reasonType: "not-vulnerable",
                created: "2026-01-01T00:00:00.000Z",
                ignoredBy: {
                  id: "user-id-1",
                  name: "Ada Example",
                  email: "ada@example.com",
                },
                disregardIfFixable: false,
              },
            },
          ],
          "SNYK-JS-A-1": [
            { "web@1.0.0 > a@1.0.0": { created: "2026-01-01T00:00:00.000Z" } },
          ],
        }),
      ),
    )

    const ignores = await getSnykProjectIgnores(access, ORG, PROJECT)

    expect(ignores.get("npm:hoek:20180212")).toEqual([
      {
        type: "not-vulnerable",
        reason: "Not used",
        by: "Ada Example",
        createdAt: "2026-01-01T00:00:00.000Z",
        expires: null,
        untilFixable: false,
        onlyPackage: null,
      },
    ])
    expect(ignores.get("SNYK-JS-A-1")).toMatchObject([
      { onlyPackage: "a@1.0.0" },
    ])
    expect(JSON.stringify([...ignores])).not.toMatch(
      /example\.com|user-id-1|web@1/,
    )
  })
})

describe("Snyk client: incomplete lists", () => {
  const issues = (answer: (page: number) => Response) => {
    let page = 0
    server.use(
      http.get(`${API}/rest/orgs/${ORG}/issues`, () => {
        page += 1
        return answer(page)
      }),
    )
    return errorOf(listSnykIgnoredIssues(access, ORG, PROJECT))
  }
  const next = (cursor: string) => ({
    next: { href: `/orgs/x/issues?starting_after=${cursor}` },
  })

  it.each([
    [
      "a page that fails",
      (page: number) =>
        page === 1
          ? HttpResponse.json({ data: [issue()], links: next("a") })
          : vendorError(500),
      "The Snyk read of the ignored issues failed (500)",
    ],
    [
      "a cursor that comes back",
      () => HttpResponse.json({ data: [issue()], links: next("a") }),
      "Snyk gave one page of the ignored issues two times",
    ],
    [
      "a next page with no cursor",
      () => HttpResponse.json({ data: [issue()], links: { next: "/orgs/x" } }),
      "Snyk gave no cursor for the next page of the ignored issues",
    ],
    [
      "a page that is gone",
      (page: number) =>
        page === 1
          ? HttpResponse.json({ data: [issue()], links: next("a") })
          : vendorError(404),
      "Snyk ended the list of the ignored issues too early",
    ],
    [
      "an answer with no list",
      () => HttpResponse.json({ jsonapi: { version: "1.0" } }),
      "The Snyk answer for the ignored issues has a wrong shape",
    ],
    [
      "an answer that is not JSON",
      () => new Response(VENDOR_TEXT),
      "The Snyk answer for the ignored issues is not usable",
    ],
  ])("is an error for %s", async (_name, answer, message) => {
    expect((await issues(answer)).message).toBe(message)
  })

  it("gives the picker a project name with no email address and no credential", async () => {
    const names = [
      "acme/csrf-token:package.json",
      "ada@example.com/web",
      "jo@b\u00FCcher.example",
      "jo\uFF20example.com",
      "acme/web password: hunter2",
      "acme/web password:hunter2",
      "acme/web api_key:hunter2",
      "api_token:hunter2",
      "password:hunter2.x",
      "password: 1234567",
      "password:1234567",
      "password:hunter2/package.json",
      "password: hunter2.json",
      "acme/password:hunter2.json",
      "signing_key:hunter2",
      "https://ada:pa55word@git.example.com/web",
    ]
    server.use(
      http.get(`${API}/rest/orgs/${ORG}/projects`, () =>
        HttpResponse.json({
          data: names.map((name, i) => project(`p-${i}`, name)),
        }),
      ),
    )
    const { items } = await listSnykProjects(access, ORG)
    expect(items[0]?.name).toBe("acme/csrf-token:package.json")
    expect(JSON.stringify(items)).not.toMatch(
      /ada@|jo@|jo\uFF20|pa55word|hunter2|1234567/,
    )
  })

  it("keeps a token that stands alone in a project name out of the picker and the source file", async () => {
    // Made at run time, so that no scanner finds a secret in this file.
    const gitlab = `glpat-${randomBytes(10).toString("hex")}`
    server.use(
      http.get(`${API}/rest/orgs/${ORG}/projects`, () =>
        HttpResponse.json({
          data: [
            project(PROJECT, `acme/web ${gitlab}`),
            project("p-2", `acme/${gitlab}:package.json`),
            project("p-3", `${gitlab.slice(0, 3)}\u200B${gitlab.slice(3)}`),
          ],
        }),
      ),
    )
    const { items } = await listSnykProjects(access, ORG)
    const file = renderSourceFile(
      {
        path: "sources/snyk/web.md",
        provider: "snyk",
        connectionId: "con_example",
        scope: {
          projects: items.map((item) => ({ ...item, organization: ORG })),
        },
      },
      "",
    )
    expect(file).toContain("name: acme/web ")
    expect(file).toContain("REDACTED")
    expect(file).not.toContain(gitlab)
  })

  it("is an error for a list that takes more than ten minutes, and the picker shows it as truncated", async () => {
    expect(
      await issues((page) => {
        if (page === 1) vi.useFakeTimers({ toFake: ["Date"] })
        vi.setSystemTime(Date.UTC(2027, 0, 1, 0, page))
        return HttpResponse.json({ data: [issue()], links: next(`c${page}`) })
      }),
    ).toBeInstanceOf(SnykListTooLongError)
    vi.useRealTimers()

    let page = 0
    server.use(
      http.get(`${API}/rest/orgs/${ORG}/projects`, () => {
        page += 1
        return HttpResponse.json({
          data: [project(`p-${page}`)],
          links: next(`c${page}`),
        })
      }),
    )
    const list = await listSnykProjects(access, ORG)
    expect(list.truncated).toBe(true)
    expect(list.items).toHaveLength(20)
  })

  it("names no issue in an error, also when the wrong field is under the id of an issue", async () => {
    server.use(
      http.get(`${API}/v1/org/${ORG}/project/${PROJECT}/ignores`, () =>
        HttpResponse.json({ "SNYK-JS-OPEN-1": [{ "*": { reason: 7 } }] }),
      ),
    )
    const error = await errorOf(getSnykProjectIgnores(access, ORG, PROJECT))
    expect(error.message).toBe(
      "The Snyk answer for the ignores has a wrong shape",
    )
  })
})

describe("Snyk client: refusals and rate limits", () => {
  const orgs = (answer: () => Response) =>
    http.get(`${API}/rest/orgs`, () => answer())
  const ignores = (answer: () => Response) =>
    http.get(`${API}/v1/org/${ORG}/project/${PROJECT}/ignores`, () => answer())

  it("does not follow a redirect, so the token stays on the host of the region", async () => {
    let followed = 0
    server.use(
      ignores(() =>
        HttpResponse.json(null, {
          status: 302,
          headers: { location: "https://other.example/ignores" },
        }),
      ),
      http.get("https://other.example/ignores", () => {
        followed += 1
        return HttpResponse.json({})
      }),
    )
    const error = await errorOf(getSnykProjectIgnores(access, ORG, PROJECT))
    expect(error).toBeInstanceOf(SnykReadError)
    expect(error.message).toBe("Snyk did not answer the read of the ignores")
    expect(followed).toBe(0)
  })

  it("tells a dead token from a read that the plan or a permission refuses", async () => {
    const read = () => errorOf(getSnykProjectIgnores(access, ORG, PROJECT))

    server.use(
      ignores(() => vendorError(401)),
      orgs(() => vendorError(401)),
    )
    expect(await read()).toBeInstanceOf(SnykUnauthorizedError)

    server.use(orgs(() => HttpResponse.json({ data: [] })))
    expect(await read()).toBeInstanceOf(SnykForbiddenError)

    server.use(ignores(() => vendorError(403)))
    const error = await read()
    expect(error).toBeInstanceOf(SnykForbiddenError)
    expect(error.message).not.toContain(VENDOR_TEXT)

    // An outage of the check does not make the token dead.
    server.use(
      ignores(() => vendorError(401)),
      orgs(() => vendorError(500)),
    )
    expect((await read()).message).toBe(
      "The Snyk read of the ignores failed (401)",
    )
  })

  it("waits for Retry-After and sends the same request again", async () => {
    let requests = 0
    server.use(
      ignores(() => {
        requests += 1
        return requests === 1
          ? vendorError(429, { "retry-after": "0.001" })
          : HttpResponse.json({})
      }),
    )
    expect((await getSnykProjectIgnores(access, ORG, PROJECT)).size).toBe(0)
    expect(requests).toBe(2)
  })

  it("waits one minute when Snyk gives no Retry-After", async () => {
    let requests = 0
    server.use(
      ignores(() => {
        requests += 1
        return requests === 1 ? vendorError(429) : HttpResponse.json({})
      }),
    )
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    const read = getSnykProjectIgnores(access, ORG, PROJECT)
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0), {
      timeout: 5_000,
    })
    await vi.advanceTimersByTimeAsync(59_000)
    expect(requests).toBe(1)
    await vi.advanceTimersByTimeAsync(1_000)
    vi.useRealTimers()
    await read
    expect(requests).toBe(2)
  })

  it.each([
    ["seconds", () => "90"],
    ["a date", () => new Date(Date.now() + 90_000).toUTCString()],
  ])("waits as long as Retry-After asks, in %s", async (_name, header) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"], now: 1_800_000_000_000 })
    let requests = 0
    server.use(
      ignores(() => {
        requests += 1
        return requests === 1
          ? vendorError(429, { "retry-after": header() })
          : HttpResponse.json({})
      }),
    )
    const read = getSnykProjectIgnores(access, ORG, PROJECT)
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0), {
      timeout: 5_000,
    })
    await vi.advanceTimersByTimeAsync(88_000)
    expect(requests).toBe(1)
    await vi.advanceTimersByTimeAsync(2_000)
    vi.useRealTimers()
    await read
    expect(requests).toBe(2)
  })

  it("does not ask again before a wait that is longer than a sync allows", async () => {
    let requests = 0
    server.use(
      ignores(() => {
        requests += 1
        return vendorError(429, { "retry-after": "3600" })
      }),
    )
    expect(
      await errorOf(getSnykProjectIgnores(access, ORG, PROJECT)),
    ).toBeInstanceOf(SnykRateLimitedError)
    expect(requests).toBe(1)
  })

  it("stops after four limited answers, and an admin request does not wait for a minute", async () => {
    let requests = 0
    const limited = (headers: Record<string, string>) => () => {
      requests += 1
      return vendorError(429, headers)
    }
    server.use(ignores(limited({ "retry-after": "0.001" })))
    expect(
      await errorOf(getSnykProjectIgnores(access, ORG, PROJECT)),
    ).toBeInstanceOf(SnykRateLimitedError)
    expect(requests).toBe(4)

    requests = 0
    server.use(orgs(limited({})))
    expect(await errorOf(listSnykOrganizations(access))).toBeInstanceOf(
      SnykRateLimitedError,
    )
    expect(requests).toBe(1)
  })
})

describe("the check of a token at connect", () => {
  const answers = {
    orgs: () => HttpResponse.json({ data: [organization] }) as Response,
    projects: () => HttpResponse.json({ data: [project()] }) as Response,
    issues: () => HttpResponse.json({ data: [issue()] }) as Response,
  }
  const verify = (overrides: Partial<typeof answers> = {}) => {
    const given = { ...answers, ...overrides }
    server.use(
      http.get(`${API}/rest/orgs`, () => given.orgs()),
      http.get(`${API}/rest/orgs/${ORG}/projects`, () => given.projects()),
      http.get(`${API}/rest/orgs/${ORG}/issues`, () => given.issues()),
    )
    // It reads no v1 ignores: msw fails a request with no handler.
    return verifySnykAccess(access)
  }

  it("names the connection with no token that stands alone in the name of the organization", async () => {
    const gitlab = `glpat-${randomBytes(10).toString("hex")}`
    const result = await verify({
      orgs: () =>
        HttpResponse.json({
          data: [
            {
              ...organization,
              attributes: { name: `Acme ${gitlab}`, slug: "acme" },
            },
          ],
        }),
    })
    expect(result).toEqual({
      ok: true,
      accountName: expect.stringMatching(/^Acme .*REDACTED/),
    })
    expect(JSON.stringify(result)).not.toContain(gitlab)
  })

  it("continues with ids in place of names when the secret scrubber fails", async () => {
    await breakScrubber()
    try {
      expect(await verify()).toEqual({ ok: true, accountName: ORG })
      expect((await listSnykProjects(access, ORG)).items).toEqual([
        { id: PROJECT, name: PROJECT },
      ])
    } finally {
      vi.unstubAllEnvs()
    }
    expect(await verify()).toEqual({ ok: true, accountName: "Acme" })
  })

  it("accepts a token that can read each part, also with an empty organization", async () => {
    expect(await verify()).toEqual({ ok: true, accountName: "Acme" })
    expect(
      await verify({
        orgs: () =>
          HttpResponse.json({
            data: [organization, { ...organization, id: "b" }],
          }),
        projects: () => HttpResponse.json({ data: [] }),
        issues: () => HttpResponse.json({ data: [] }),
      }),
    ).toEqual({ ok: true, accountName: "Acme and 1 more" })
  })

  it.each([
    [
      "a wrong token or a wrong region",
      { orgs: () => vendorError(401) },
      /does not accept this token.*SNYK-EU-01 is the region.*Enterprise plan.*View Ignores/,
    ],
    [
      "a plan without the API",
      { orgs: () => vendorError(403) },
      /read of the organizations.*SNYK-EU-01 is the region.*Snyk Enterprise plan.*View Ignores/,
    ],
    [
      "a missing permission for the issues",
      { issues: () => vendorError(403) },
      /read of the ignored issues.*View Project History/,
    ],
    [
      "an account with no organization",
      { orgs: () => HttpResponse.json({ data: [] }) },
      /can read no Snyk organization/,
    ],
    [
      "a rate limit",
      { projects: () => vendorError(429) },
      /Try again in a minute/,
    ],
  ])("gives a reason for %s", async (_name, overrides, reason) => {
    const result = await verify(overrides)
    expect(result).toEqual({ ok: false, error: expect.stringMatching(reason) })
    expect(JSON.stringify(result)).not.toContain(TOKEN)
    expect(JSON.stringify(result)).not.toContain(VENDOR_TEXT)
  })
})
