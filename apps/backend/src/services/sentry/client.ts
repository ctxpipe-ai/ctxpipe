import { z } from "zod"

import {
  type SentryApiHost,
  sentryApiHostSchema,
} from "../../lib/connection-config.js"
import { readBoundedJson } from "../connectors/bounded-json.js"
import type {
  SentryIssueForMirror,
  SentryProjectForMirror,
} from "./converter.js"

/** The scopes that the token must have, and no other scope (ADR-084). */
const SENTRY_REQUIRED_SCOPES = ["org:read", "project:read", "event:read"]

/** The most bytes of one Sentry answer. A page of 100 issues is far below it. */
const SENTRY_MAX_RESPONSE_BYTES = 32 * 1024 * 1024

/** The routes that the admin calls in the browser wait at most this long. */
const SENTRY_INTERACTIVE_MAX_WAIT_MS = 10_000

/** The credentials and the place of one Sentry organization. */
type SentryAccess = {
  apiHost: SentryApiHost
  organizationSlug: string
  apiToken: string
}

/** Sentry does not accept the token any more (401). */
export class SentryUnauthorizedError extends Error {
  constructor() {
    super("Sentry does not accept the token")
    this.name = "SentryUnauthorizedError"
  }
}

/** Sentry gave no usable answer: an outage, a rate limit, or a timeout. */
export class SentryUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "SentryUnavailableError"
  }
}

/**
 * One GET. On a rate limit, wait for the reset that Sentry gives and send the
 * same request again, so the caller's step still succeeds.
 */
async function sentryGet(input: {
  apiHost: SentryApiHost
  apiToken: string
  path: string
  search?: Record<string, string>
  /**
   * The most time that rate-limit waits may add up to. A browser HTTP request
   * sets it. When the next wait is over the limit, the 429 response goes to
   * the caller.
   */
  maxWaitMs?: number
  /** The time to wait for each request. Tests set a short one. */
  timeoutMs?: number
}): Promise<Response> {
  const url = new URL(`https://${input.apiHost}/api/0${input.path}`)
  for (const [name, value] of Object.entries(input.search ?? {}))
    url.searchParams.set(name, value)
  let waitedMs = 0
  for (let attempt = 0; ; attempt += 1) {
    // Do not follow a redirect: the token stays on the hosts of the list.
    // Sentry answers 302 for a project with a new slug.
    const response = await fetch(url, {
      headers: {
        accept: "application/json",
        authorization: `Bearer ${input.apiToken}`,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(input.timeoutMs ?? 30_000),
    }).catch((cause: unknown) => {
      throw new SentryUnavailableError("Sentry did not answer", { cause })
    })
    if (response.status === 401) throw new SentryUnauthorizedError()
    if (response.status !== 429 || attempt >= 4) return response
    // The reset is in UTC seconds since the epoch.
    const resetMs =
      Number(response.headers.get("x-sentry-rate-limit-reset")) * 1000 -
      Date.now()
    const delayMs =
      resetMs > 0 ? Math.min(resetMs, 60_000) : 1_000 * 2 ** attempt
    if (waitedMs + delayMs > (input.maxWaitMs ?? Number.POSITIVE_INFINITY))
      return response
    waitedMs += delayMs
    await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
}

async function readJson<T>(
  response: Response,
  schema: z.ZodType<T>,
  what: string,
): Promise<T> {
  if (!response.ok)
    throw new SentryUnavailableError(
      `Sentry ${what} failed (${response.status})`,
    )
  try {
    return schema.parse(
      await readBoundedJson(response, SENTRY_MAX_RESPONSE_BYTES),
    )
  } catch {
    // The message of a JSON or schema error can hold text of the answer, and
    // the text of an issue must not go into a log: no cause here.
    throw new SentryUnavailableError(
      `Sentry ${what} gave an answer that ctxpipe cannot read`,
    )
  }
}

/**
 * The cursor of the next page, or null on the last page. Sentry gives a
 * `rel="next"` link on each page, and `results="false"` on the last one. An
 * answer without it does not tell that the list is complete, so it fails: an
 * issue that is not in the list loses its file.
 */
function nextCursor(response: Response): string | null {
  const next = response.headers
    .get("link")
    ?.split(/,\s*(?=<)/)
    .find((link) => link.includes('rel="next"'))
  if (next?.includes('results="false"')) return null
  const cursor = next?.includes('results="true"')
    ? /cursor="([^"]+)"/.exec(next)?.[1]
    : null
  if (!cursor)
    throw new SentryUnavailableError("Sentry gave a list without its next page")
  return cursor
}

/**
 * Read the pages of one list until `enough`, at most `maxPages`. `truncated`:
 * Sentry has more pages. A cursor that comes again is an error: a partial list
 * looks complete, and an issue that is not in it loses its file.
 */
async function readPages<T>(input: {
  get: (cursor: Record<string, string>) => Promise<Response>
  schema: z.ZodType<T[]>
  what: string
  maxPages: number
  enough?: (items: T[]) => boolean
}): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  for (let page = 0; page < input.maxPages; page += 1) {
    const response = await input.get(cursor ? { cursor } : {})
    items.push(...(await readJson(response, input.schema, input.what)))
    cursor = nextCursor(response)
    if (!cursor) return { items, truncated: false }
    if (input.enough?.(items)) break
    if (seen.has(cursor))
      throw new Error(`Sentry ${input.what} gave the same page cursor twice`)
    seen.add(cursor)
  }
  return { items, truncated: true }
}

const nullableString = z.string().nullish().default(null)

const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  platform: nullableString,
  teams: z.array(z.object({ slug: z.string() })).default([]),
})

/** `metadata` holds what the SDK sent, so a value can have any type. */
const metadataString = z.string().nullable().catch(null)

// Only the fields that the mirror renders. Zod drops the rest, so an email
// address of a user or the message of an error never reaches a file by itself.
const issueSchema = z.object({
  id: z.string(),
  shortId: nullableString,
  title: z.string(),
  culprit: nullableString,
  permalink: nullableString,
  level: z.string(),
  status: z.string(),
  substatus: nullableString,
  // `firstSeen` and `count` are for the time range of the request, and
  // `lifetime` is for the full life of the issue.
  firstSeen: nullableString,
  lastSeen: nullableString,
  count: z.coerce.number(),
  lifetime: z
    .object({ count: z.coerce.number(), firstSeen: nullableString })
    .nullish(),
  metadata: z
    .object({ filename: metadataString, function: metadataString })
    .nullish(),
  assignedTo: z.object({ type: z.string(), name: z.string() }).nullish(),
  statusDetails: z
    .object({
      inRelease: nullableString,
      inNextRelease: z.boolean().nullish(),
      inCommit: z
        .object({
          id: z.string(),
          repository: z.object({ url: nullableString }).nullish(),
          pullRequest: z
            .object({
              id: z.string(),
              title: nullableString,
              externalUrl: nullableString,
            })
            .nullish(),
        })
        .nullish(),
    })
    .nullish(),
  /** The linked tickets of other tools. */
  annotations: z
    .array(z.object({ displayName: z.string(), url: nullableString }))
    .default([]),
})

function toIssue(
  issue: z.infer<typeof issueSchema>,
): SentryIssueForMirror | null {
  // The short id is the file name. Sentry gives null only for a broken issue.
  if (!issue.shortId) return null
  const commit = issue.statusDetails?.inCommit
  return {
    id: issue.id,
    shortId: issue.shortId,
    title: issue.title,
    culprit: issue.culprit,
    url: issue.permalink,
    level: issue.level,
    status: issue.status,
    substatus: issue.substatus,
    firstSeen: issue.lifetime?.firstSeen ?? issue.firstSeen,
    lastSeen: issue.lastSeen,
    count: issue.lifetime?.count ?? issue.count,
    file: issue.metadata?.filename ?? null,
    function: issue.metadata?.function ?? null,
    assignee: issue.assignedTo ?? null,
    fix: {
      release: issue.statusDetails?.inRelease ?? null,
      nextRelease: issue.statusDetails?.inNextRelease ?? false,
      commit: commit
        ? {
            sha: commit.id,
            repositoryUrl: commit.repository?.url ?? null,
            pullRequest: commit.pullRequest
              ? {
                  number: commit.pullRequest.id,
                  title: commit.pullRequest.title,
                  url: commit.pullRequest.externalUrl,
                }
              : null,
          }
        : null,
    },
    tickets: issue.annotations.map(({ displayName, url }) => ({
      name: displayName,
      url,
    })),
  }
}

const organizationPath = (slug: string) =>
  `/organizations/${encodeURIComponent(slug)}`

/**
 * Check that the token is valid, has the three read scopes only, and can read
 * the organization. Gives the API host of the organization, or the reason to
 * show the admin.
 */
export async function verifySentryAccess(input: {
  apiToken: string
  organizationSlug: string
}): Promise<
  | { ok: true; apiHost: SentryApiHost; organizationSlug: string }
  | { ok: false; error: string }
> {
  const request = {
    // `sentry.io` holds the tokens, and forwards a read of an organization to
    // its region.
    apiHost: "sentry.io" as const,
    apiToken: input.apiToken,
    maxWaitMs: SENTRY_INTERACTIVE_MAX_WAIT_MS,
  }
  let scopes: string[]
  try {
    const index = await readJson(
      await sentryGet({ ...request, path: "/" }),
      z.object({ auth: z.object({ scopes: z.array(z.string()) }) }),
      "token check",
    )
    scopes = index.auth.scopes
  } catch (error) {
    if (error instanceof SentryUnauthorizedError)
      return { ok: false, error: "Sentry does not accept this token." }
    throw error
  }
  const extra = scopes.filter(
    (scope) => !SENTRY_REQUIRED_SCOPES.includes(scope),
  )
  if (extra.length)
    return {
      ok: false,
      error: `Remove these permissions from the integration: ${extra.join(", ")}. The connector only reads. Use only ${SENTRY_REQUIRED_SCOPES.join(", ")}.`,
    }
  const missing = SENTRY_REQUIRED_SCOPES.filter(
    (scope) => !scopes.includes(scope),
  )
  if (missing.length)
    return {
      ok: false,
      error: `Give the integration these permissions: ${missing.join(", ")}.`,
    }
  const response = await sentryGet({
    ...request,
    path: `${organizationPath(input.organizationSlug)}/`,
    search: { detailed: "0" },
  })
  if (response.status === 403 || response.status === 404)
    return {
      ok: false,
      error:
        "The token cannot read this Sentry organization. Check the organization slug.",
    }
  const organization = await readJson(
    response,
    z.object({ slug: z.string(), links: z.object({ regionUrl: z.string() }) }),
    "organization read",
  )
  const host = sentryApiHostSchema.safeParse(
    URL.parse(organization.links.regionUrl)?.host,
  )
  if (!host.success)
    return {
      ok: false,
      error:
        "This Sentry organization is in a region that ctxpipe does not support. ctxpipe supports the United States and the European Union.",
    }
  return {
    ok: true,
    apiHost: host.data,
    organizationSlug: organization.slug,
  }
}

/** The projects of the organization, for the scope picker. */
export async function listSentryProjects(access: SentryAccess): Promise<{
  projects: Array<{ slug: string; name: string }>
  truncated: boolean
}> {
  const { items, truncated } = await readPages({
    get: (cursor) =>
      sentryGet({
        ...access,
        path: `${organizationPath(access.organizationSlug)}/projects/`,
        search: cursor,
        maxWaitMs: SENTRY_INTERACTIVE_MAX_WAIT_MS,
      }),
    schema: z.array(z.object({ slug: z.string(), name: z.string() })),
    what: "project list",
    // The project picker lists at most 1,000 projects.
    maxPages: 10,
  })
  return { projects: items, truncated }
}

/**
 * Read one project. `not_found` (404, or 302 for a project with a new slug)
 * and `forbidden` (403) are permanent. Other failures throw, so a caller can
 * retry them.
 */
export async function getSentryProject(
  access: SentryAccess & { projectSlug: string; timeoutMs?: number },
): Promise<SentryProjectForMirror | "not_found" | "forbidden"> {
  const response = await sentryGet({
    ...access,
    path: `/projects/${encodeURIComponent(access.organizationSlug)}/${encodeURIComponent(access.projectSlug)}/`,
  })
  if (response.status === 404 || response.status === 302) return "not_found"
  if (response.status === 403) return "forbidden"
  const project = await readJson(response, projectSchema, "project")
  return {
    id: project.id,
    // The slug is a path segment of the mirror, so it is the one of the
    // scope, never the one in the answer.
    slug: access.projectSlug,
    name: project.name,
    platform: project.platform,
    teams: project.teams.map((team) => team.slug),
  }
}

/** Sentry reads a time with no zone as UTC. */
const sentryTime = (time: Date) => time.toISOString().slice(0, 19)

/**
 * The error issues of one project with an event in the last 90 days, newest
 * event first, at most 500. One request for each page of issues, whatever the
 * issues hold.
 */
export async function listSentryIssues(
  access: SentryAccess & { projectId: string },
): Promise<SentryIssueForMirror[]> {
  // A fixed range: an event that arrives between two pages cannot move an
  // issue from a page that is not read yet to one that is.
  const end = new Date()
  const start = new Date(end)
  // 90 days and 500 issues: PagerDuty has the same limits (ADR-034).
  start.setUTCDate(start.getUTCDate() - 90)
  const maxIssues = 500
  // Two pages can both give an issue.
  const distinct = (items: z.infer<typeof issueSchema>[]) => {
    const issues = new Map<string, SentryIssueForMirror>()
    for (const item of items) {
      const issue = toIssue(item)
      if (issue) issues.set(issue.shortId, issue)
    }
    return [...issues.values()]
  }
  const { items, truncated } = await readPages({
    get: (cursor) =>
      sentryGet({
        ...access,
        path: `${organizationPath(access.organizationSlug)}/issues/`,
        search: {
          project: access.projectId,
          // Each status: without a query, Sentry gives only unresolved issues.
          query: "issue.category:error",
          sort: "date",
          // The largest page that Sentry gives.
          limit: "100",
          start: sentryTime(start),
          end: sentryTime(end),
          // No event histogram.
          groupStatsPeriod: "",
          ...cursor,
        },
      }),
    schema: z.array(issueSchema),
    what: "issue list",
    // A page can hold fewer issues than the limit.
    maxPages: 50,
    enough: (all) => distinct(all).length >= maxIssues,
  })
  const issues = distinct(items)
  // An issue that is not in the list loses its file, so a partial list fails.
  if (truncated && issues.length < maxIssues)
    throw new Error("Sentry gave too many pages with few issues")
  return issues.slice(0, maxIssues)
}
