import type { z } from "zod"

import { assertNotInOrgDbContext } from "../../db/client.js"
import {
  ProviderAnswerTooLargeError,
  readBoundedBytes,
  readBoundedJson,
} from "../connectors/bounded-json.js"
import { MicrosoftUnauthorizedError } from "../microsoft-entra/access.js"

/*
 * Reads of Microsoft Graph v1.0 as the person who connected.
 * https://learn.microsoft.com/en-us/graph/overview
 */

const GRAPH = "https://graph.microsoft.com/v1.0/"

/** A link to the next page is opaque, but it must stay at Microsoft Graph. */
const isGraphUrl = (value: string) => {
  if (!URL.canParse(value)) return false
  const { origin, pathname } = new URL(value)
  return `${origin}${pathname}`.startsWith(GRAPH)
}

/** The message holds no text from Microsoft, because it can name a file. */
export class MicrosoftGraphError extends Error {
  constructor(readonly status: number) {
    super(`The Microsoft Graph request failed (${status})`)
    this.name = "MicrosoftGraphError"
  }

  /** SharePoint also limits with a 503. */
  get isRateLimit(): boolean {
    return this.status === 429 || this.status === 503
  }

  /** The app or the person cannot read this, or it does not exist. */
  get isNoAccess(): boolean {
    return [401, 403, 404, 423].includes(this.status)
  }
}

/** The access of one connection to Microsoft Graph, shared by one sync. */
export type MicrosoftGraph = {
  withToken: <T>(call: (token: string) => Promise<T>) => Promise<T>
  /** A person waits for the answer: one more try, and no long wait. */
  isInteractive: boolean
  /** Microsoft asked for no request before this time. */
  pausedUntil: number
}

const JSON_MAX_BYTES = 64 * 1024 * 1024
/** The limits of SharePoint for one person use a window of five minutes. */
const MAX_WAIT_MS = 5 * 60 * 1000

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * One GET. A rate limit and a server error get the same request again, after
 * the time that Microsoft asks for
 * (https://learn.microsoft.com/en-us/sharepoint/dev/general-development/how-to-avoid-getting-throttled-or-blocked-in-sharepoint-online).
 * The answer is good, or a redirect that the caller must check.
 */
async function request(
  graph: MicrosoftGraph,
  url: string,
  deadlineAt = Number.POSITIVE_INFINITY,
): Promise<Response> {
  assertNotInOrgDbContext()
  if (!isGraphUrl(url))
    throw new Error("The URL is not a URL of Microsoft Graph")
  /** Refuses a wait after the deadline. */
  const waitFor = async (ms: number) => {
    if (Date.now() + ms >= deadlineAt)
      throw new Error("The deadline of the Microsoft Graph request is over")
    await sleep(ms)
  }
  const maxRetries = graph.isInteractive ? 1 : 5
  for (let attempt = 0; ; attempt += 1) {
    const pause = graph.pausedUntil - Date.now()
    if (pause > 0) await waitFor(pause)
    const response = await graph
      .withToken(async (token) => {
        const answer = await fetch(url, {
          headers: {
            accept: "application/json",
            authorization: `Bearer ${token}`,
            // The form that SharePoint asks for, so that it limits less.
            "user-agent": "ISV|ctxpipe|ctxpipe/1.0",
          },
          // A redirect must not take the token to another host.
          redirect: "manual",
          signal: AbortSignal.timeout(
            Math.max(1, Math.min(60_000, deadlineAt - Date.now())),
          ),
        })
        if (answer.status === 401) throw new MicrosoftUnauthorizedError()
        return answer
      })
      .catch((error: unknown) => {
        // The new token is good, so this person has no access here.
        throw error instanceof MicrosoftUnauthorizedError
          ? new MicrosoftGraphError(401)
          : error
      })
    if (response.ok || response.status === 302) return response
    void response.body?.cancel().catch(() => {})
    const wait = (Number(response.headers.get("retry-after")) || 0) * 1000
    const canRetry = response.status === 429 || response.status >= 500
    if (!canRetry || attempt >= maxRetries || wait > MAX_WAIT_MS)
      throw new MicrosoftGraphError(response.status)
    const delay = wait || 2 ** attempt * 1000 + Math.random() * 1000
    // The other requests of this sync wait too.
    if (wait && !graph.isInteractive)
      graph.pausedUntil = Math.max(graph.pausedUntil, Date.now() + wait)
    else await waitFor(graph.isInteractive ? Math.min(delay, 2_000) : delay)
  }
}

/** The URL of a path. The host is fixed, and each segment is encoded. */
export function graphUrl(
  segments: readonly string[],
  query: Record<string, string> = {},
): string {
  if (segments.some((segment) => /^\.{0,2}$/.test(segment)))
    throw new Error("A path of Microsoft Graph has an empty segment")
  // The path of a site has `:` and its id has `,`, and both are safe there.
  const path = segments
    .map((segment) =>
      encodeURIComponent(segment).replace(/%3A/g, ":").replace(/%2C/g, ","),
    )
    .join("/")
  const url = new URL(`${GRAPH}${path}`)
  url.search = new URLSearchParams(query).toString()
  return url.href
}

export async function readGraph<T>(
  graph: MicrosoftGraph,
  schema: z.ZodType<T>,
  url: string,
  deadlineAt?: number,
): Promise<T> {
  const response = await request(graph, url, deadlineAt)
  if (!response.ok) throw new MicrosoftGraphError(response.status)
  return schema.parse(await readBoundedJson(response, JSON_MAX_BYTES))
}

/** A list has more data than ctxpipe holds. */
export class GraphListTooLongError extends Error {
  constructor() {
    super("A list of Microsoft Graph is too long")
    this.name = "GraphListTooLongError"
  }
}

/**
 * Each page of a list, from its first URL. A list that does not come to its
 * end throws: a caller must not take a part of it for all of it. The limits of
 * size and time are for the memory of the worker and for a list with no end. A
 * caller that catches `GraphListTooLongError` has the start of the list.
 */
export async function* graphPages<
  T extends { "@odata.nextLink"?: string | undefined },
>(
  graph: MicrosoftGraph,
  schema: z.ZodType<T>,
  first: string,
): AsyncGenerator<T> {
  const seen = new Set<string>()
  const deadlineAt = Date.now() + 30 * 60 * 1000
  let bytes = 0
  for (let url: string | undefined = first; url;) {
    if (seen.has(url)) throw new Error("Microsoft Graph repeated a list page")
    seen.add(url)
    const page: T = await readGraph(graph, schema, url).catch(
      (error: unknown) => {
        // The start of the list was open, so this is not a lost access.
        throw seen.size > 1 &&
          error instanceof MicrosoftGraphError &&
          error.isNoAccess
          ? new Error("A list of Microsoft Graph did not come to its end")
          : error
      },
    )
    bytes += JSON.stringify(page).length
    if (bytes > 128 * 1024 * 1024 || Date.now() > deadlineAt)
      throw new GraphListTooLongError()
    yield page
    url = page["@odata.nextLink"]
  }
}

/** The hosts of the download URLs of SharePoint. */
const isDownloadUrl = (location: string | null): location is string => {
  if (!location || !URL.canParse(location)) return false
  const url = new URL(location)
  return (
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    /^(?:[a-z0-9-]+\.)+(?:sharepoint\.com|svc\.ms)$/.test(url.hostname)
  )
}

/**
 * The bytes of a file. Microsoft Graph answers with a redirect to a URL that
 * holds a short-lived credential
 * (https://learn.microsoft.com/en-us/graph/api/driveitem-get-content). So the
 * download sends no token, follows no second redirect, and no error of it
 * names the URL.
 */
export async function downloadGraphFile(
  graph: MicrosoftGraph,
  segments: readonly string[],
  maxBytes: number,
  deadlineAt = Number.POSITIVE_INFINITY,
): Promise<Buffer> {
  for (let attempt = 0; ; attempt += 1) {
    const answer = await request(graph, graphUrl(segments), deadlineAt)
    if (answer.ok) return readBoundedBytes(answer, maxBytes)
    void answer.body?.cancel().catch(() => {})
    const location = answer.headers.get("location")
    if (!isDownloadUrl(location))
      throw new Error("Microsoft Graph sent the download to an unknown host")
    let status = 0
    try {
      const file = await fetch(location, {
        redirect: "manual",
        signal: AbortSignal.timeout(
          Math.max(1, Math.min(120_000, deadlineAt - Date.now())),
        ),
      })
      if (file.ok) return await readBoundedBytes(file, maxBytes)
      void file.body?.cancel().catch(() => {})
      status = file.status
    } catch (error) {
      if (error instanceof ProviderAnswerTooLargeError) throw error
      // The error of `fetch` can hold the URL.
    }
    // The URL can end before its use, so each try asks for a new one.
    if (attempt >= 2 || Date.now() >= deadlineAt)
      throw new MicrosoftGraphError(status)
    await sleep(2 ** attempt * 1000)
  }
}
