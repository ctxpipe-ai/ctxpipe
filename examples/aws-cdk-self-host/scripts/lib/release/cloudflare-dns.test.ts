import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test"

import { HttpResponse, http } from "msw"

import { setupFetchMocks } from "../test-msw"
import { cloudflareDns, cloudflareToken, stackRecords } from "./cloudflare-dns"

/*
 * A fake Cloudflare API at the HTTP level: one zone with its records. The
 * module must write the records of a run, replace a record of the same name
 * and type, and delete only the records at the run's name or below it.
 */

type Row = {
  id: string
  name: string
  type: string
  content: string
  proxied: boolean
  comment?: string
}
let rows: Row[] = []
let nextId = 1
const calls: string[] = []
const TOKEN = "cf-test-token"
const API = "https://api.cloudflare.com/client/v4"

const ok = (result: unknown, info?: object) =>
  HttpResponse.json({ success: true, errors: [], result, result_info: info })
const authorized = (request: Request) =>
  request.headers.get("authorization") === `Bearer ${TOKEN}`
const denied = () =>
  HttpResponse.json(
    {
      success: false,
      errors: [{ code: 10000, message: "Authentication error" }],
      result: null,
    },
    { status: 403 },
  )

const server = setupFetchMocks(
  http.get(`${API}/zones`, ({ request }) => {
    if (!authorized(request)) return denied()
    const name = new URL(request.url).searchParams.get("name")
    return ok(name === "ctxpipe.dev" ? [{ id: "zone-1", name }] : [])
  }),
  http.get(`${API}/zones/zone-1/dns_records`, ({ request }) => {
    if (!authorized(request)) return denied()
    const params = new URL(request.url).searchParams
    const suffix = params.get("name.endswith") ?? ""
    const page = Number(params.get("page") ?? "1")
    // Two records a page, so that the module reads each page.
    const matching = rows.filter((row) => row.name.endsWith(suffix))
    return ok(matching.slice((page - 1) * 2, page * 2), {
      page,
      total_pages: Math.max(1, Math.ceil(matching.length / 2)),
    })
  }),
  http.post(`${API}/zones/zone-1/dns_records`, async ({ request }) => {
    const body = (await request.json()) as Omit<Row, "id">
    calls.push(`POST ${body.name}`)
    const row = { id: String(nextId++), ...body }
    rows.push(row)
    return ok(row)
  }),
  http.put(
    `${API}/zones/zone-1/dns_records/:id`,
    async ({ request, params }) => {
      const body = (await request.json()) as Omit<Row, "id">
      calls.push(`PUT ${body.name}`)
      rows = rows.map((row) =>
        row.id === params.id ? { id: row.id, ...body } : row,
      )
      return ok({ id: params.id })
    },
  ),
  http.delete(`${API}/zones/zone-1/dns_records/:id`, ({ params }) => {
    calls.push(`DELETE ${rows.find((row) => row.id === params.id)?.name}`)
    rows = rows.filter((row) => row.id !== params.id)
    return ok({ id: params.id })
  }),
  http.get(`${API}/ips`, () =>
    ok({
      ipv4_cidrs: ["173.245.48.0/20", "103.21.244.0/22"],
      ipv6_cidrs: ["2400:cb00::/32"],
    }),
  ),
)

const row = (name: string, type = "CNAME"): Row => ({
  id: String(nextId++),
  name,
  type,
  content: "x",
  proxied: false,
})

beforeAll(() => server.enable())
afterAll(() => server.disable())
beforeEach(() => {
  rows = []
  calls.length = 0
})

const domain = "selfhost-test.ctxpipe.dev"
// The output `DnsRecords` of a stack with external DNS.
const output = JSON.stringify([
  {
    name: domain,
    type: "CNAME",
    value: "Ctxpipe-alb-123.us-east-1.elb.amazonaws.com",
  },
  {
    name: `abc._domainkey.${domain}`,
    type: "CNAME",
    value: "abc.dkim.amazonses.com",
  },
])

describe("stackRecords", () => {
  test("proxies only the domain, and keeps the DKIM records unproxied", () => {
    expect(stackRecords(output, domain)).toEqual([
      {
        name: domain,
        type: "CNAME",
        value: "ctxpipe-alb-123.us-east-1.elb.amazonaws.com",
        proxied: true,
      },
      {
        name: `abc._domainkey.${domain}`,
        type: "CNAME",
        value: "abc.dkim.amazonses.com",
        proxied: false,
      },
    ])
  })

  test("fails on a record type that it does not write", () => {
    expect(() =>
      stackRecords(
        JSON.stringify([{ name: domain, type: "A", value: "1.2.3.4" }]),
        domain,
      ),
    ).toThrow(/A record/)
  })
})

describe("cloudflareDns", () => {
  const dns = () => cloudflareDns(TOKEN, domain)

  test("writes the records of a run, and replaces a record of the same name and type", async () => {
    // A record of an earlier deploy of the same run (the upgrade deploys again).
    rows = [{ ...row(domain), content: "old-alb" }]
    await dns().write(stackRecords(output, domain), "ctxpipe release test r1")

    expect(calls).toEqual([`PUT ${domain}`, `POST abc._domainkey.${domain}`])
    expect(rows).toMatchObject([
      {
        name: domain,
        type: "CNAME",
        content: "ctxpipe-alb-123.us-east-1.elb.amazonaws.com",
        proxied: true,
        ttl: 1,
        comment: "ctxpipe release test r1",
      },
      {
        name: `abc._domainkey.${domain}`,
        type: "CNAME",
        content: "abc.dkim.amazonses.com",
        proxied: false,
        ttl: 1,
        comment: "ctxpipe release test r1",
      },
    ])
  })

  test("deletes each record at the name or below it, on each page, and no other record of the zone", async () => {
    rows = [
      row(domain),
      row(`_a1b2.${domain}`),
      row(`abc._domainkey.${domain}`),
      row(`def._domainkey.${domain}`),
      row("app.ctxpipe.dev"),
      // Its name ends with the name, but it is not below it.
      row(`old${domain}`),
    ]

    const deleted = await dns().deleteAll()

    expect(deleted.sort()).toEqual(
      [
        domain,
        `_a1b2.${domain}`,
        `abc._domainkey.${domain}`,
        `def._domainkey.${domain}`,
      ]
        .map((name) => `${name} CNAME`)
        .sort(),
    )
    expect(rows.map((r) => r.name)).toEqual(["app.ctxpipe.dev", `old${domain}`])
  })

  test("writes no record when a name is not at the name or below it", async () => {
    // A stack output (or a bug) that names another host of the zone.
    const wanted = [
      ...stackRecords(output, domain),
      {
        name: "hub.ctxpipe.dev",
        type: "CNAME" as const,
        value: "other.example.com",
        proxied: true,
      },
    ]
    rows = [row("hub.ctxpipe.dev")]

    await expect(
      dns().write(wanted, "ctxpipe release test r1"),
    ).rejects.toThrow(
      /at selfhost-test.ctxpipe.dev or below it only, not: hub.ctxpipe.dev/,
    )
    expect(calls).toEqual([])
    expect(rows.map((r) => r.name)).toEqual(["hub.ctxpipe.dev"])
  })

  test("gives the Cloudflare IPv4 ranges", async () => {
    expect(await dns().ipv4Ranges()).toEqual([
      "173.245.48.0/20",
      "103.21.244.0/22",
    ])
  })

  test("fails with the answer of Cloudflare, and for a zone that the token does not see", async () => {
    await expect(cloudflareDns("wrong", domain).records()).rejects.toThrow(
      /403 10000 Authentication error/,
    )
    await expect(
      cloudflareDns(TOKEN, "selfhost-test.example.com").records(),
    ).rejects.toThrow(/no zone example.com/)
  })
})

describe("cloudflareToken", () => {
  test("fails with the name of the keychain item when it is missing", () => {
    expect(() => cloudflareToken("ctxpipe-test-no-such-item-1857")).toThrow(
      /keychain has no item ctxpipe-test-no-such-item-1857/,
    )
  })
})
