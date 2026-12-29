import { z } from "zod"

import { assertNotInOrgDbContext } from "../../db/client.js"
import {
  SNYK_REGIONS,
  type SnykRegion,
} from "../../domain/workspace-sources/providers/snyk.js"
import { scrubForModel } from "../../retrieval/services/scrubForModel.js"
import { readBoundedJson } from "../connectors/bounded-json.js"
import type { SnykIgnore, SnykIgnoredIssue } from "./accepted-risks.js"
import {
  snykName,
  snykPlainText,
  type SnykProjectForMirror,
} from "./converter.js"

/** The region and the token of one connection. */
type SnykAccess = { region: SnykRegion; apiToken: string }

/** Snyk does not accept the token any more. */
export class SnykUnauthorizedError extends Error {
  constructor() {
    super("Snyk does not accept the token")
    this.name = "SnykUnauthorizedError"
  }
}

/** The token works, but Snyk refuses this read (a permission or the plan). */
export class SnykForbiddenError extends Error {
  constructor(readonly what: string) {
    super(`Snyk refused the read of the ${what}`)
    this.name = "SnykForbiddenError"
  }
}

/** A read that failed, or an answer that ctxpipe cannot use. */
export class SnykReadError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "SnykReadError"
  }
}

/** A list takes more time than one sync has for it. */
export class SnykListTooLongError extends Error {
  constructor(readonly what: string) {
    super(`The Snyk list of the ${what} is too long`)
    this.name = "SnykListTooLongError"
  }
}

/** Snyk still limits the requests after the waits. */
export class SnykRateLimitedError extends Error {
  constructor() {
    super("Snyk limits the requests of this token")
    this.name = "SnykRateLimitedError"
  }
}

/** What an admin reads when Snyk limits a request of the setup. */
export const SNYK_BUSY =
  "Snyk limits the requests of this token now. Try again in a minute."

/** An admin request waits at most this long for a rate limit. */
const INTERACTIVE = { maxWaitMs: 10_000 }

/**
 * The time to wait after a 429. `Retry-After` has seconds or a date. Snyk
 * documents no such header, so without it this is the interval of the limit,
 * one minute:
 * https://docs.snyk.io/developer-tools/snyk-api/rest-api/about-the-rest-api
 */
function rateLimitWaitMs(response: Response): number {
  const header = response.headers.get("retry-after") ?? ""
  const waitMs = Number(header) * 1000 || Date.parse(header) - Date.now()
  return waitMs > 0 ? waitMs : 60_000
}

/**
 * One GET. The host comes from the fixed list of regions, and a redirect is
 * an error, so the token stays on Snyk. After a rate limit, it waits as long
 * as Snyk asks and sends the same request again, at most three times. A wait
 * that is longer than `maxWaitMs` ends the read.
 *
 * No error holds a text of the answer, the URL, or the token.
 */
async function send(
  access: SnykAccess,
  path: string,
  search: Record<string, string>,
  maxWaitMs: number,
): Promise<Response> {
  assertNotInOrgDbContext()
  const url = new URL(path, SNYK_REGIONS[access.region].apiUrl)
  for (const [name, value] of Object.entries(search))
    url.searchParams.set(name, value)
  let waitedMs = 0
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, {
      headers: {
        accept: "application/vnd.api+json, application/json",
        authorization: `token ${access.apiToken}`,
      },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    })
    if (response.status !== 429) return response
    response.body?.cancel().catch(() => {})
    const delayMs = rateLimitWaitMs(response)
    waitedMs += delayMs
    if (attempt >= 3 || waitedMs > maxWaitMs) throw new SnykRateLimitedError()
    await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
}

/**
 * The version of the REST API. Snyk serves the newest stable version of each
 * endpoint on or before this date.
 */
const REST = { version: "2026-03-25", limit: "100" }

type Read<T> = {
  path: string
  search?: Record<string, string>
  /** What the read gives, for an error text. */
  what: string
  schema: z.ZodType<T>
  maxWaitMs?: number
}

/**
 * One read, or `not_found` (404). A 401 can also come from a plan without the
 * API, so ctxpipe asks Snyk if the token still works before it calls the
 * token refused.
 */
async function read<T>(
  access: SnykAccess,
  input: Read<T>,
): Promise<T | "not_found"> {
  const maxWaitMs = input.maxWaitMs ?? 5 * 60_000
  const response = await send(
    access,
    input.path,
    input.search ?? {},
    maxWaitMs,
  ).catch((cause: unknown) => {
    if (cause instanceof SnykRateLimitedError) throw cause
    throw new SnykReadError(
      `Snyk did not answer the read of the ${input.what}`,
      {
        cause,
      },
    )
  })
  if (response.ok) {
    let body: unknown
    try {
      body = await readBoundedJson(response, 32 * 1024 * 1024)
    } catch {
      throw new SnykReadError(
        `The Snyk answer for the ${input.what} is not usable`,
      )
    }
    const parsed = input.schema.safeParse(body)
    // A parse error can quote the body, and its path can hold the id of an
    // issue. So the error names only the read.
    if (parsed.success) return parsed.data
    throw new SnykReadError(
      `The Snyk answer for the ${input.what} has a wrong shape`,
    )
  }
  response.body?.cancel().catch(() => {})
  if (response.status === 404) return "not_found"
  if (response.status === 403) throw new SnykForbiddenError(input.what)
  if (response.status === 401) {
    const check = await send(access, "/rest/orgs", REST, maxWaitMs)
    check.body?.cancel().catch(() => {})
    if (check.status === 401) throw new SnykUnauthorizedError()
    if (check.ok || check.status === 403)
      throw new SnykForbiddenError(input.what)
  }
  throw new SnykReadError(
    `The Snyk read of the ${input.what} failed (${response.status})`,
  )
}

const linkSchema = z.union([z.string(), z.object({ href: z.string() })])

/** One page of a REST list. An answer without `data` is not an empty list. */
const pageOf = <T extends z.ZodTypeAny>(item: T) =>
  z.object({
    data: z.array(item),
    links: z.object({ next: linkSchema.nullish() }).nullish(),
  })

/** The cursor of the next page, or null at the end of the list. */
function nextCursor(
  next: z.infer<typeof linkSchema> | null | undefined,
  what: string,
): string | null {
  if (!next) return null
  const href = typeof next === "string" ? next : next.href
  // Only the cursor comes from the answer. The host and the path do not.
  const cursor = new URLSearchParams(href.split("?")[1] ?? "").get(
    "starting_after",
  )
  if (!cursor)
    throw new SnykReadError(
      `Snyk gave no cursor for the next page of the ${what}`,
    )
  return cursor
}

/**
 * The items of a REST list. A missing item is a delete, so a list that this
 * function cannot read to its end is not a shorter list. A page that fails or
 * comes back again is an error, and so is a list of a sync that takes more
 * than ten minutes. A list for the picker has `maxPages`, and `truncated` is
 * true when it ends there.
 */
async function readList<T extends z.ZodTypeAny>(
  access: SnykAccess,
  input: Omit<Read<unknown>, "schema"> & { item: T; maxPages?: number },
): Promise<{ items: z.infer<T>[]; truncated: boolean } | "not_found"> {
  const items: z.infer<T>[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  const endsAt = Date.now() + 10 * 60_000
  for (let page = 0; page < (input.maxPages ?? Infinity); page += 1) {
    if (Date.now() > endsAt) throw new SnykListTooLongError(input.what)
    const answer: z.infer<ReturnType<typeof pageOf<T>>> | "not_found" =
      await read(access, {
        ...input,
        schema: pageOf(input.item),
        search: {
          ...REST,
          ...input.search,
          ...(cursor ? { starting_after: cursor } : {}),
        },
      })
    if (answer === "not_found") {
      if (page === 0) return answer
      throw new SnykReadError(
        `Snyk ended the list of the ${input.what} too early`,
      )
    }
    items.push(...answer.data)
    cursor = nextCursor(answer.links?.next, input.what)
    if (!cursor) return { items, truncated: false }
    if (seen.has(cursor))
      throw new SnykReadError(
        `Snyk gave one page of the ${input.what} two times`,
      )
    seen.add(cursor)
  }
  return { items, truncated: true }
}

const text = z.string().nullish().default(null)
const texts = z
  .array(z.string())
  .nullish()
  .transform((list) => list ?? [])

// Each schema has only the fields that a file shows. Zod drops the rest, so
// email addresses, user ids, code flows, and descriptions never reach the
// converter.

const organizationSchema = z.object({
  id: z.string(),
  attributes: z.object({ name: z.string(), slug: z.string() }),
})

const issueCountsSchema = z.object({
  critical: z.number().default(0),
  high: z.number().default(0),
  medium: z.number().default(0),
  low: z.number().default(0),
})

const projectSchema = z
  .object({
    id: z.string(),
    attributes: z.object({
      name: z.string(),
      type: text,
      origin: text,
      status: text,
      created: text,
      target_file: text,
      target_reference: text,
      business_criticality: texts,
      tags: z
        .array(z.object({ key: text, value: text }))
        .nullish()
        .transform((tags) => tags ?? []),
    }),
    meta: z
      .object({ latest_issue_counts: issueCountsSchema.nullish() })
      .nullish(),
    relationships: z
      .object({
        target: z
          .object({
            data: z
              .object({
                attributes: z
                  .object({ display_name: text, url: text })
                  .nullish(),
              })
              .nullish(),
          })
          .nullish(),
      })
      .nullish(),
  })
  .transform(
    ({ id, attributes, meta, relationships }): SnykProjectForMirror => {
      const target = relationships?.target?.data?.attributes
      return {
        id: id.toLowerCase(),
        name: attributes.name,
        type: attributes.type,
        origin: attributes.origin,
        active: attributes.status !== "inactive",
        createdAt: attributes.created,
        targetName: target?.display_name ?? null,
        targetUrl: target?.url ?? null,
        targetFile: attributes.target_file || null,
        targetReference: attributes.target_reference || null,
        businessCriticality: attributes.business_criticality,
        tags: attributes.tags.flatMap(({ key, value }) =>
          key ? [value ? `${key}: ${value}` : key] : [],
        ),
        issueCounts: meta?.latest_issue_counts ?? null,
      }
    },
  )

const issueSchema = z.object({
  attributes: z.object({
    key: z.string(),
    key_asset: text,
    title: z.string(),
    type: z.string(),
    status: z.string(),
    ignored: z.boolean(),
    effective_severity_level: z.string(),
    problems: z
      .array(z.object({ id: z.string() }))
      .nullish()
      .transform((list) => (list ?? []).map(({ id }) => id)),
    classes: z
      .array(z.object({ id: z.string() }))
      .nullish()
      .transform((list) => (list ?? []).map(({ id }) => id)),
    coordinates: z
      .array(
        z.object({
          is_upgradeable: z.boolean().nullish(),
          is_patchable: z.boolean().nullish(),
          is_fixable_snyk: z.boolean().nullish(),
          representations: z
            .array(
              z.object({
                dependency: z
                  .object({ package_name: text, package_version: text })
                  .nullish(),
                sourceLocation: z.object({ file: text }).nullish(),
              }),
            )
            .nullish()
            .transform((list) => list ?? []),
        }),
      )
      .nullish()
      .transform((list) => list ?? []),
  }),
  relationships: z.object({
    scan_item: z.object({ data: z.object({ id: z.string() }) }),
  }),
})

const ignoreSchema = z
  .object({
    reason: text,
    reasonType: text,
    ignoredBy: z.object({ name: text }).nullish(),
    disregardIfFixable: z.boolean().nullish(),
    expires: text,
    created: text,
  })
  .transform((ignore): Omit<SnykIgnore, "onlyPackage"> => ({
    type: ignore.reasonType,
    reason: ignore.reason,
    by: ignore.ignoredBy?.name ?? null,
    createdAt: ignore.created,
    expires: ignore.expires,
    untilFixable: ignore.disregardIfFixable ?? false,
  }))

const policySchema = z.object({
  attributes: z.object({
    action_type: z.string(),
    action: z.object({
      data: z.object({ ignore_type: text, reason: text, expires: text }),
    }),
    conditions_group: z.object({
      conditions: z.array(
        z.object({
          field: z.string(),
          operator: z.string(),
          value: z.string(),
        }),
      ),
    }),
    created_at: text,
    created_by: z.object({ name: text }).nullish(),
    review: z.string(),
  }),
})

const organizationPath = (organizationId: string) =>
  `/rest/orgs/${encodeURIComponent(organizationId)}`

/**
 * The items with their names after the secret scrubber (ADR-072), then after
 * the rules of `clean`. When the scrubber fails, each name is the id, so the
 * setup continues and shows no text that nothing checked.
 */
async function withSafeNames(
  items: Array<{ id: string; attributes: { name: string } }>,
  clean: (name: string) => string,
): Promise<Array<{ id: string; name: string }>> {
  // The scrubber logs its own failure.
  const names = await scrubForModel(
    items.map(({ attributes }) => attributes.name),
  ).catch(() => [])
  return items.map(({ id }, index) => ({
    id,
    name: clean(names[index] ?? "") || id,
  }))
}

/** The organizations that the token can read, at most 1,000. */
export async function listSnykOrganizations(
  access: SnykAccess,
  maxPages = 10,
): Promise<{
  items: Array<{ id: string; name: string }>
  truncated: boolean
}> {
  const list = await readList(access, {
    ...INTERACTIVE,
    path: "/rest/orgs",
    what: "organizations",
    item: organizationSchema,
    maxPages,
  })
  if (list === "not_found") throw new SnykForbiddenError("organizations")
  return {
    // Each member of the ctxpipe organization can see the name of the first.
    items: await withSafeNames(list.items, snykPlainText),
    truncated: list.truncated,
  }
}

/** The projects of one organization for the scope picker, at most 2,000. */
export async function listSnykProjects(
  access: SnykAccess,
  organizationId: string,
  maxPages = 20,
): Promise<{ items: Array<{ id: string; name: string }>; truncated: boolean }> {
  const list = await readList(access, {
    ...INTERACTIVE,
    path: `${organizationPath(organizationId)}/projects`,
    what: "projects",
    item: z.object({
      id: z.string(),
      attributes: z.object({ name: z.string() }),
    }),
    maxPages,
  })
  if (list === "not_found") throw new SnykForbiddenError("projects")
  return {
    // The picker writes the name into the source file, which is in git.
    items: await withSafeNames(
      list.items.map((item) => ({ ...item, id: item.id.toLowerCase() })),
      snykName,
    ),
    truncated: list.truncated,
  }
}

/** The name and the slug of one organization, or `not_found`. */
export async function getSnykOrganization(
  access: SnykAccess,
  organizationId: string,
): Promise<{ name: string; slug: string } | "not_found"> {
  const answer = await read(access, {
    path: organizationPath(organizationId),
    search: { version: REST.version },
    what: "organization",
    schema: z.object({ data: organizationSchema }),
  })
  return answer === "not_found" ? answer : answer.data.attributes
}

/**
 * The projects of one organization by id, with their target and issue
 * counts: one request for each 100 ids. A project that is gone is not in the
 * map.
 */
export async function getSnykProjects(
  access: SnykAccess,
  organizationId: string,
  projectIds: readonly string[],
): Promise<Map<string, SnykProjectForMirror>> {
  const projects = new Map<string, SnykProjectForMirror>()
  for (let start = 0; start < projectIds.length; start += 100) {
    const list = await readList(access, {
      path: `${organizationPath(organizationId)}/projects`,
      search: {
        ids: projectIds.slice(start, start + 100).join(","),
        expand: "target",
        "meta.latest_issue_counts": "true",
      },
      what: "projects",
      item: projectSchema,
    })
    if (list === "not_found") continue
    for (const project of list.items) projects.set(project.id, project)
  }
  return projects
}

/**
 * The issues of one project that Snyk ignores and that no fix resolved.
 *
 * ctxpipe never asks for an issue that nobody accepted. The check of each
 * answer drops such an issue too, when Snyk does not apply a filter. It also
 * drops the findings of the type `secrets`.
 */
export async function listSnykIgnoredIssues(
  access: SnykAccess,
  organizationId: string,
  projectId: string,
): Promise<SnykIgnoredIssue[]> {
  const list = await readList(access, {
    path: `${organizationPath(organizationId)}/issues`,
    search: {
      "scan_item.id": projectId,
      "scan_item.type": "project",
      ignored: "true",
      status: "open",
    },
    what: "ignored issues",
    item: issueSchema,
  })
  if (list === "not_found") throw new SnykForbiddenError("ignored issues")
  return list.items.flatMap(({ attributes, relationships }) => {
    const { coordinates } = attributes
    const places = coordinates.flatMap(({ representations }) => representations)
    return attributes.ignored &&
      attributes.status === "open" &&
      attributes.type !== "secrets" &&
      relationships.scan_item.data.id.toLowerCase() === projectId
      ? [
          {
            key: attributes.key,
            assetKey: attributes.key_asset,
            title: attributes.title,
            type: attributes.type,
            severity: attributes.effective_severity_level,
            problems: attributes.problems,
            weaknesses: attributes.classes.filter((id) => /^CWE-\d+$/.test(id)),
            packages: places.flatMap(({ dependency }) =>
              dependency?.package_name
                ? [
                    [dependency.package_name, dependency.package_version]
                      .filter(Boolean)
                      .join(" "),
                  ]
                : [],
            ),
            files: places.flatMap(
              ({ sourceLocation }) => sourceLocation?.file ?? [],
            ),
            noFix:
              coordinates.length > 0 &&
              coordinates.every(
                (place) =>
                  place.is_upgradeable === false &&
                  place.is_patchable === false &&
                  !place.is_fixable_snyk,
              ),
          },
        ]
      : []
  })
}

/**
 * The ignores that people made in one project, by the id of the issue. Each
 * ignore has a dependency path, and `*` is each path. The path is a dependency
 * tree, so only the package at its end leaves this function.
 */
export async function getSnykProjectIgnores(
  access: SnykAccess,
  organizationId: string,
  projectId: string,
): Promise<Map<string, SnykIgnore[]>> {
  const answer = await read(access, {
    path: `/v1/org/${encodeURIComponent(organizationId)}/project/${encodeURIComponent(projectId)}/ignores`,
    what: "ignores",
    schema: z.record(z.string(), z.array(z.record(z.string(), ignoreSchema))),
  })
  if (answer === "not_found") throw new SnykForbiddenError("ignores")
  return new Map(
    Object.entries(answer).map(([issueId, ignores]) => [
      issueId,
      ignores.flatMap((byPath) =>
        Object.entries(byPath).map(([path, ignore]) => ({
          ...ignore,
          onlyPackage:
            path.trim() === "*"
              ? null
              : (path.split(" > ").at(-1)?.trim() ?? ""),
        })),
      ),
    ]),
  )
}

/**
 * The ignores of the repositories of an organization (Snyk Code Consistent
 * Ignores) that need no review or that a reviewer approved, by the finding.
 * Such a policy has one condition, which names one finding. ctxpipe does not
 * know what another form of policy accepts, so it reads no decision from it.
 */
export async function listSnykIgnorePolicies(
  access: SnykAccess,
  organizationId: string,
): Promise<Map<string, SnykIgnore[]>> {
  const list = await readList(access, {
    path: `${organizationPath(organizationId)}/policies`,
    search: { review: "approved,not-required" },
    what: "ignore policies",
    item: policySchema,
  })
  if (list === "not_found") throw new SnykForbiddenError("ignore policies")
  const policies = new Map<string, SnykIgnore[]>()
  for (const { attributes } of list.items) {
    const [condition, ...more] = attributes.conditions_group.conditions
    if (
      attributes.action_type !== "ignore" ||
      !["approved", "not-required"].includes(attributes.review) ||
      condition?.field !== "snyk/asset/finding/v1" ||
      condition.operator !== "includes" ||
      more.length
    )
      continue
    policies.set(condition.value, [
      ...(policies.get(condition.value) ?? []),
      {
        type: attributes.action.data.ignore_type,
        reason: attributes.action.data.reason,
        by: attributes.created_by?.name ?? null,
        createdAt: attributes.created_at,
        expires: attributes.action.data.expires,
        untilFixable: false,
        onlyPackage: null,
      },
    ])
  }
  return policies
}

/** What an admin checks when Snyk refuses a token or a read. */
export const snykRefusalChecks = (region: SnykRegion) =>
  `Check that the token did not end, that ${region} is the region of your Snyk account, that the organization has the Snyk Enterprise plan, and that the token has the permissions View Organization, View Project, View Project History, and View Ignores.`

/**
 * Check that the token works in its region, and that it can read the projects
 * and the ignored issues of the first organization. The first sync finds a
 * missing permission for ignores: that read needs a project, and nobody
 * selected one yet. Gives the name to show for the connection, or the reason to
 * show the admin.
 */
export async function verifySnykAccess(
  access: SnykAccess,
): Promise<{ ok: true; accountName: string } | { ok: false; error: string }> {
  try {
    const organizations = await listSnykOrganizations(access, 1)
    const [first, ...others] = organizations.items
    if (!first)
      return {
        ok: false,
        error:
          "The token works, but it can read no Snyk organization. Give the service account access to an organization.",
      }
    await listSnykProjects(access, first.id, 1)
    await read(access, {
      ...INTERACTIVE,
      path: `${organizationPath(first.id)}/issues`,
      search: { version: REST.version, limit: "10", ignored: "true" },
      what: "ignored issues",
      schema: z.unknown(),
    })
    return {
      ok: true,
      accountName: others.length
        ? `${first.name} and ${organizations.truncated ? "more than " : ""}${others.length} more`
        : first.name,
    }
  } catch (error) {
    if (error instanceof SnykUnauthorizedError)
      return {
        ok: false,
        error: `Snyk does not accept this token. ${snykRefusalChecks(access.region)}`,
      }
    if (error instanceof SnykForbiddenError)
      return {
        ok: false,
        error: `Snyk refused the read of the ${error.what}. ${snykRefusalChecks(access.region)}`,
      }
    if (error instanceof SnykRateLimitedError)
      return { ok: false, error: SNYK_BUSY }
    throw error
  }
}
