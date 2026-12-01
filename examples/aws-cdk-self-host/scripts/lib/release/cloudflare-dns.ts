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
const CLOUDFLARE_TOKEN_ITEM = "ctxpipe-selfhost-test-cloudflare-dns"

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

/** A DNS name without its final dot, in lower case. */
export const hostName = (value: string) =>
  value.replace(/\.$/, "").toLowerCase()

/** The records that the stack output `DnsRecords` asks for (a JSON list). */
export function stackRecords(output: string, domain: string): RunRecord[] {
  return (
    JSON.parse(output) as { name: string; type: string; value: string }[]
  ).map((record) => {
    if (record.type !== "CNAME")
      throw new Error(
        `DnsRecords has a ${record.type} record (${record.name}); the harness writes CNAME records only.`,
      )
    return {
      name: hostName(record.name),
      type: "CNAME",
      value: hostName(record.value),
      // Only the domain goes through Cloudflare (and its Access app); the
      // DKIM records must answer with their own value.
      proxied: hostName(record.name) === hostName(domain),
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

/**
 * The records at `domain` and below it, in its Cloudflare zone (the last two
 * labels, `ctxpipe.dev`), through the API with `token`. The token can edit
 * each record of the zone, so the client writes and deletes only names at
 * `domain` or below it.
 */
export function cloudflareDns(token: string, domain: string) {
  const name = hostName(domain)
  const zoneName = name.split(".").slice(-2).join(".")
  const inScope = (host: string) => host === name || host.endsWith(`.${name}`)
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

  /** Each record at the name or below it. */
  const records = async (): Promise<CloudflareRecord[]> => {
    const id = await zone()
    const out: CloudflareRecord[] = []
    for (let page = 1; ; page++) {
      const { result, result_info } = await call<CloudflareRecord[]>(
        "GET",
        `/zones/${id}/dns_records?name.endswith=${encodeURIComponent(name)}&per_page=100&page=${page}`,
      )
      out.push(...result.filter((record) => inScope(record.name)))
      if (!result_info || page >= result_info.total_pages) return out
    }
  }

  return {
    records,

    /**
     * Writes each record; a record of that name and type is replaced. It
     * writes none when a name is not at the name or below it.
     */
    async write(wanted: RunRecord[], comment: string): Promise<void> {
      const outside = wanted.filter((record) => !inScope(record.name))
      if (outside.length > 0)
        throw new Error(
          `The harness writes records at ${name} or below it only, not: ${outside.map((r) => r.name).join(", ")}`,
        )
      const id = await zone()
      const there = await records()
      for (const record of wanted) {
        const body = {
          name: record.name,
          type: record.type,
          content: record.value,
          proxied: record.proxied,
          ttl: 1,
          comment,
        }
        const existing = there.find(
          (r) => r.name === record.name && r.type === record.type,
        )
        if (existing)
          await call("PUT", `/zones/${id}/dns_records/${existing.id}`, body)
        else await call("POST", `/zones/${id}/dns_records`, body)
      }
    },

    /** Deletes each record at the name or below it; returns their names. */
    async deleteAll(): Promise<string[]> {
      const id = await zone()
      const there = await records()
      for (const record of there)
        await call("DELETE", `/zones/${id}/dns_records/${record.id}`)
      return there.map((record) => `${record.name} ${record.type}`)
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
