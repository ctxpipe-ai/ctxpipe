import { spawnSync } from "node:child_process"
import { userInfo } from "node:os"

/*
 * The DNS records of a release-test run on a name whose DNS is at
 * Cloudflare (ADR-076 decision 7.3): the harness plays the DNS admin of a
 * customer. It writes the records that the stack asks for (its output
 * `DnsRecords`) and the validation record of the run's certificate, and it
 * deletes them in the teardown. The token has DNS edit on the zone; a person
 * makes it once and puts it in the keychain of the agent host.
 */

/** The keychain item of the Cloudflare API token (account: the host user). */
export const CLOUDFLARE_TOKEN_ITEM = "ctxpipe-selfhost-test-cloudflare-dns"

const API = "https://api.cloudflare.com/client/v4"

/** A record of the run: `proxied` only for the domain itself. */
export type RunRecord = {
  name: string
  type: "CNAME"
  value: string
  proxied: boolean
}

/** Reads the token from the macOS keychain; fails with the item's name. */
export function cloudflareToken(item = CLOUDFLARE_TOKEN_ITEM): string {
  const account = userInfo().username
  const result = spawnSync(
    "security",
    ["find-generic-password", "-s", item, "-a", account, "-w"],
    { encoding: "utf8" },
  )
  const token = result.stdout?.trim()
  if (result.status !== 0 || !token)
    throw new Error(
      `No Cloudflare API token: the keychain has no item ${item} (account ${account}). A person makes a token with DNS edit on the zone and adds it: security add-generic-password -s ${item} -a ${account} -w`,
    )
  return token
}

/** The records that the stack output `DnsRecords` asks for (a JSON list). */
export function stackRecords(output: string, domain: string): RunRecord[] {
  const name = (value: string) => value.replace(/\.$/, "").toLowerCase()
  return (
    JSON.parse(output) as { name: string; type: string; value: string }[]
  ).map((record) => {
    if (record.type !== "CNAME")
      throw new Error(
        `DnsRecords has a ${record.type} record (${record.name}); the harness writes CNAME records only.`,
      )
    return {
      name: name(record.name),
      type: "CNAME",
      value: name(record.value),
      // Only the domain goes through Cloudflare (and its Access app); the
      // DKIM records must answer with their own value.
      proxied: name(record.name) === name(domain),
    }
  })
}

type Envelope<T> = {
  success: boolean
  errors?: { code: number; message: string }[]
  result: T
  result_info?: { page: number; total_pages: number }
}

type CloudflareRecord = {
  id: string
  name: string
  type: string
  content: string
  proxied?: boolean
}

export type CloudflareDns = ReturnType<typeof cloudflareDns>

/** The records of the Cloudflare zone `zoneName`, through the API with `token`. */
export function cloudflareDns(token: string, zoneName: string) {
  const call = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Envelope<T>> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const envelope = (await response.json().catch(() => undefined)) as
      | Envelope<T>
      | undefined
    if (!response.ok || !envelope?.success)
      throw new Error(
        `Cloudflare ${method} ${path.split("?")[0]}: ${response.status} ${(envelope?.errors ?? []).map((e) => `${e.code} ${e.message}`).join("; ")}`,
      )
    return envelope
  }

  let zoneId: Promise<string> | undefined
  const zone = () =>
    (zoneId ??= call<{ id: string }[]>(
      "GET",
      `/zones?name=${encodeURIComponent(zoneName)}`,
    ).then(({ result }) => {
      const id = result[0]?.id
      if (!id) throw new Error(`The Cloudflare token sees no zone ${zoneName}.`)
      return id
    }))

  /** Each record at `domain` or below it. */
  const recordsUnder = async (domain: string): Promise<CloudflareRecord[]> => {
    const id = await zone()
    const name = domain.replace(/\.$/, "").toLowerCase()
    const out: CloudflareRecord[] = []
    for (let page = 1; ; page++) {
      const { result, result_info } = await call<CloudflareRecord[]>(
        "GET",
        `/zones/${id}/dns_records?name.endswith=${encodeURIComponent(name)}&per_page=100&page=${page}`,
      )
      out.push(
        ...result.filter(
          (record) => record.name === name || record.name.endsWith(`.${name}`),
        ),
      )
      if (!result_info || page >= result_info.total_pages) return out
    }
  }

  return {
    recordsUnder,

    /** Writes each record; a record of that name and type is replaced. */
    async write(records: RunRecord[], comment: string): Promise<void> {
      const id = await zone()
      for (const record of records) {
        const body = {
          name: record.name,
          type: record.type,
          content: record.value,
          proxied: record.proxied,
          ttl: 1,
          comment,
        }
        const existing = (await recordsUnder(record.name)).find(
          (r) => r.name === record.name && r.type === record.type,
        )
        if (existing)
          await call("PUT", `/zones/${id}/dns_records/${existing.id}`, body)
        else await call("POST", `/zones/${id}/dns_records`, body)
      }
    },

    /** Deletes each record at `domain` or below it; returns their names. */
    async deleteUnder(domain: string): Promise<string[]> {
      const id = await zone()
      const records = await recordsUnder(domain)
      for (const record of records)
        await call("DELETE", `/zones/${id}/dns_records/${record.id}`)
      return records.map((record) => `${record.name} ${record.type}`)
    },

    /** The published IPv4 ranges of Cloudflare: the only sources of a proxied name. */
    async ipv4Ranges(): Promise<string[]> {
      const { result } = await call<{ ipv4_cidrs: string[] }>("GET", "/ips")
      if (result.ipv4_cidrs.length === 0)
        throw new Error("Cloudflare gave no IPv4 ranges.")
      return result.ipv4_cidrs
    },
  }
}
