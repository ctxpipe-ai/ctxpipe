import { z } from "zod"

import { assertNotInOrgDbContext } from "../../db/client.js"
import {
  DATADOG_REQUIRED_SCOPES,
  type DatadogScopeName,
  type DatadogSite,
  datadogNameSchema,
} from "../../domain/workspace-sources/providers/datadog.js"
import { readBoundedJson } from "../connectors/bounded-json.js"
import type {
  DatadogMonitor,
  DatadogNotebook,
  DatadogService,
  DatadogSlo,
} from "./converter.js"

/** The site and the access token of one connection. */
export type DatadogAccess = { site: DatadogSite; accessToken: string }

/** Datadog does not accept the access token any more. */
export class DatadogUnauthorizedError extends Error {
  constructor() {
    super("Datadog does not accept the access token")
    this.name = "DatadogUnauthorizedError"
  }
}

/** The access token works, but Datadog refuses this read. */
export class DatadogForbiddenError extends Error {
  constructor(readonly scope: DatadogScopeName) {
    super(`Datadog refused a read that needs the scope ${scope}`)
    this.name = "DatadogForbiddenError"
  }
}

/** The definitions of one list are too large for one team or service. */
export class DatadogListTooLongError extends Error {
  constructor(readonly what: string) {
    super(`The Datadog list of ${what} is too large`)
    this.name = "DatadogListTooLongError"
  }
}

/** Datadog still limits the requests after the waits. */
export class DatadogRateLimitedError extends Error {
  constructor() {
    super("Datadog limits the requests of this organization")
    this.name = "DatadogRateLimitedError"
  }
}

/** What an admin reads when Datadog limits a request of the setup. */
export const DATADOG_BUSY =
  "Datadog limits the requests of your organization now. Try again in a minute."

/** An admin request waits at most this long, so that no person waits for minutes. */
const INTERACTIVE = { maxWaitMs: 10_000 }

/**
 * One GET. The host comes from the fixed list of sites, and a redirect is an
 * error, so the token stays on Datadog. On a rate limit, wait for the reset
 * that Datadog gives and send the same request again.
 *
 * No error holds a text of the answer, the URL, or the token.
 */
async function send(
  access: DatadogAccess,
  path: string,
  search: Record<string, string>,
  maxWaitMs: number,
): Promise<Response> {
  assertNotInOrgDbContext()
  const url = new URL(path, `https://api.${access.site}`)
  for (const [name, value] of Object.entries(search))
    url.searchParams.set(name, value)
  let waitedMs = 0
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, {
      headers: {
        accept: "application/json",
        authorization: `Bearer ${access.accessToken}`,
      },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    })
    if (response.status !== 429) return response
    response.body?.cancel().catch(() => {})
    const reset = Number(response.headers.get("x-ratelimit-reset"))
    const delayMs =
      Number.isFinite(reset) && reset > 0
        ? Math.min(reset, 60) * 1000
        : 1000 * 2 ** attempt
    waitedMs += delayMs
    if (attempt >= 4 || waitedMs > maxWaitMs)
      throw new DatadogRateLimitedError()
    await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
}

/** The body as `schema`. The parse error of a body can quote it, so it stays out. */
async function parseBody<T>(
  response: Response,
  schema: z.ZodType<T>,
  what: string,
): Promise<T> {
  let body: unknown
  try {
    body = await readBoundedJson(response, 32 * 1024 * 1024)
  } catch {
    throw new Error(`The Datadog answer for ${what} is not usable`)
  }
  const parsed = schema.safeParse(body)
  if (parsed.success) return parsed.data
  const field = parsed.error.issues[0]?.path.join(".") ?? ""
  throw new Error(`The Datadog answer for ${what} has a wrong field: ${field}`)
}

/**
 * Whether Datadog accepts the access token. This endpoint needs no scope, so
 * it tells a token that does not work from a token with a missing scope.
 */
async function tokenWorks(
  access: DatadogAccess,
  maxWaitMs: number,
): Promise<boolean> {
  const response = await send(access, "/api/v2/validate_keys", {}, maxWaitMs)
  response.body?.cancel().catch(() => {})
  if (response.ok) return true
  if (response.status === 401 || response.status === 403) return false
  throw new Error(`The Datadog token check failed (${response.status})`)
}

type Read<T> = {
  path: string
  search?: Record<string, string>
  scope: DatadogScopeName
  /** What the read gives, for an error text. */
  what: string
  schema: z.ZodType<T>
  maxWaitMs?: number
}

/**
 * One read of content, or `not_found` (404). For a refused read, it asks
 * Datadog if the token still works.
 */
async function read<T>(
  access: DatadogAccess,
  input: Read<T>,
): Promise<T | "not_found"> {
  const maxWaitMs = input.maxWaitMs ?? Number.POSITIVE_INFINITY
  const response = await send(access, input.path, input.search ?? {}, maxWaitMs)
  if (response.ok) return parseBody(response, input.schema, input.what)
  response.body?.cancel().catch(() => {})
  if (response.status === 404) return "not_found"
  if (response.status === 401 || response.status === 403) {
    if (await tokenWorks(access, maxWaitMs))
      throw new DatadogForbiddenError(input.scope)
    throw new DatadogUnauthorizedError()
  }
  throw new Error(
    `The Datadog read of ${input.what} failed (${response.status})`,
  )
}

type Page<T> = {
  items: T[]
  /** The number of items in the full list, when Datadog gives it. */
  total?: number | null | undefined
}

/**
 * Each item of a list. A missing item is a delete, so a list that this
 * function cannot read to its end is an error, never a shorter list:
 * - only an empty page ends the list, never a short page;
 * - an item that comes back again is an error: the pages moved during the
 *   read, so another item can be missing;
 * - a list with fewer items than a total that Datadog gave is an error;
 * - a list with more than 32 MB of definitions is an error.
 */
async function readList<T extends { id: string }>(
  access: DatadogAccess,
  input: Omit<Read<Page<T>>, "search"> & {
    search: (page: { index: number; offset: number }) => Record<string, string>
  },
): Promise<T[]> {
  const items = new Map<string, T>()
  let total = 0
  let size = 0
  for (let index = 0; ; index += 1) {
    const page = await read(access, {
      ...input,
      search: input.search({ index, offset: items.size }),
    })
    if (page === "not_found")
      throw new Error(`Datadog does not have the list of ${input.what}`)
    total = Math.max(total, page.total ?? 0)
    if (page.items.length === 0) {
      if (total > items.size)
        throw new Error(`Datadog ended the list of ${input.what} too early`)
      return [...items.values()]
    }
    for (const item of page.items) {
      if (items.has(item.id))
        throw new Error(`Datadog gave one of the ${input.what} two times`)
      items.set(item.id, item)
      size += Buffer.byteLength(JSON.stringify(item))
    }
    if (size > 32 * 1024 * 1024) throw new DatadogListTooLongError(input.what)
  }
}

const text = z.string().nullish().default(null)
const texts = z
  .array(z.string())
  .nullish()
  .transform((list) => list ?? [])
const number = z.number().nullish().default(null)
const list = <T extends z.ZodTypeAny>(item: T) =>
  z
    .array(item)
    .nullish()
    .transform((items): Array<z.infer<T>> => items ?? [])

// Each schema has only the fields that a file shows. Zod drops the rest, so
// people, states, and values never reach the converter. The `data` of a list is
// always an array: an answer without it is an error, not an empty list.

const entitySchema = z.object({
  metadata: z
    .object({
      additionalOwners: list(z.object({ name: z.string() })),
      links: list(z.object({ name: text, type: text, url: z.string() })),
      contacts: list(z.object({ name: text, type: text, contact: z.string() })),
    })
    .nullish(),
  spec: z
    .object({
      tier: text,
      lifecycle: text,
      type: text,
      languages: texts,
      dependsOn: texts,
      componentOf: texts,
    })
    .nullish(),
  integrations: z
    .object({
      pagerduty: z.object({ serviceURL: text }).nullish(),
      opsgenie: z.object({ serviceURL: text }).nullish(),
    })
    .nullish(),
  datadog: z
    .object({
      codeLocations: list(z.object({ repositoryURL: text, paths: texts })),
    })
    .nullish(),
})

const servicePageSchema = z
  .object({
    data: z.array(
      z.object({
        id: z.string(),
        attributes: z.object({
          name: z.string(),
          namespace: text,
          displayName: text,
          description: text,
          owner: text,
          tags: texts,
        }),
        relationships: z
          .object({
            schema: z
              .object({ data: z.object({ id: z.string() }).nullish() })
              .nullish(),
          })
          .nullish(),
      }),
    ),
    included: list(
      z.object({
        id: text,
        type: text,
        attributes: z.object({ schema: entitySchema.nullish() }).nullish(),
      }),
    ),
    meta: z.object({ count: number }).nullish(),
  })
  .transform(({ data, included, meta }): Page<DatadogService> => {
    const schemas = new Map(
      included.flatMap(({ id, type, attributes }) =>
        id && type === "schema" && attributes?.schema
          ? [[id, attributes.schema] as const]
          : [],
      ),
    )
    return {
      total: meta?.count,
      items: data.map(({ id, attributes, relationships }) => {
        const schema = schemas.get(relationships?.schema?.data?.id ?? id)
        return {
          id,
          name: attributes.name,
          namespace: attributes.namespace ?? "default",
          displayName: attributes.displayName,
          description: attributes.description,
          owners: [
            ...(attributes.owner ? [attributes.owner] : []),
            ...(schema?.metadata?.additionalOwners ?? []).map(
              (owner) => owner.name,
            ),
          ],
          tags: attributes.tags,
          tier: schema?.spec?.tier ?? null,
          lifecycle: schema?.spec?.lifecycle ?? null,
          type: schema?.spec?.type ?? null,
          languages: schema?.spec?.languages ?? [],
          dependsOn: schema?.spec?.dependsOn ?? [],
          componentOf: schema?.spec?.componentOf ?? [],
          links: schema?.metadata?.links ?? [],
          contacts: schema?.metadata?.contacts ?? [],
          onCall: [
            schema?.integrations?.pagerduty?.serviceURL,
            schema?.integrations?.opsgenie?.serviceURL,
          ].flatMap((url) => (url ? [url] : [])),
          code: (schema?.datadog?.codeLocations ?? []).flatMap(
            ({ repositoryURL, paths }) =>
              repositoryURL ? [{ repository: repositoryURL, paths }] : [],
          ),
        }
      }),
    }
  })

/**
 * The services of the Software Catalog that a filter selects, in one list
 * with their definitions.
 * https://docs.datadoghq.com/api/latest/software-catalog/get-a-list-of-entities/
 */
export function listDatadogServices(
  access: DatadogAccess,
  filter: { owner: string } | { name: string },
): Promise<DatadogService[]> {
  return readList(access, {
    path: "/api/v2/catalog/entity",
    scope: "apm_service_catalog_read",
    what: "services",
    schema: servicePageSchema,
    search: ({ offset }) => ({
      "filter[kind]": "service",
      ...("owner" in filter
        ? { "filter[owner]": filter.owner }
        : { "filter[name]": filter.name }),
      include: "schema",
      "page[limit]": "100",
      "page[offset]": String(offset),
    }),
  })
}

const monitorSchema = z
  .object({
    id: z.number().int(),
    name: text,
    type: z.string(),
    query: z.string(),
    message: text,
    tags: texts,
    priority: number,
    created: text,
    draft_status: text,
    assets: list(z.object({ name: text, url: z.string() })),
    options: z
      .object({
        thresholds: z
          .record(z.string(), z.union([z.number(), z.string()]).nullable())
          .nullish(),
        notify_no_data: z.boolean().nullish(),
        no_data_timeframe: number,
        on_missing_data: text,
        renotify_interval: number,
        escalation_message: text,
      })
      .nullish(),
  })
  .transform((monitor): DatadogMonitor => ({
    id: String(monitor.id),
    name: monitor.name,
    type: monitor.type,
    query: monitor.query,
    message: monitor.message,
    escalationMessage: monitor.options?.escalation_message ?? null,
    tags: monitor.tags,
    priority: monitor.priority,
    draft: monitor.draft_status === "draft",
    thresholds: Object.entries(monitor.options?.thresholds ?? {}).flatMap(
      ([name, value]) => (value === null ? [] : [{ name, value }]),
    ),
    noDataMinutes: monitor.options?.notify_no_data
      ? monitor.options.no_data_timeframe
      : null,
    onMissingData: monitor.options?.on_missing_data ?? null,
    renotifyMinutes: monitor.options?.renotify_interval ?? null,
    runbooks: monitor.assets,
    createdAt: monitor.created,
  }))

/**
 * The monitors with one tag, for example `service:web`. Datadog gives no
 * total, so only an empty page ends the list.
 * https://docs.datadoghq.com/api/latest/monitors/get-all-monitors/
 */
export function listDatadogMonitors(
  access: DatadogAccess,
  tag: string,
): Promise<DatadogMonitor[]> {
  return readList(access, {
    path: "/api/v1/monitor",
    scope: "monitors_read",
    what: "monitors",
    schema: z.array(monitorSchema).transform((items) => ({ items })),
    search: ({ index }) => ({
      monitor_tags: tag,
      page: String(index),
      page_size: "200",
    }),
  })
}

const metricQueries = list(z.object({ name: text, query: text }))
const formula = z.object({ formula: z.string() }).nullish()

const sloSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: text,
    type: z.string(),
    tags: texts,
    groups: texts,
    monitor_ids: list(z.number().int()),
    thresholds: list(
      z.object({
        timeframe: z.string(),
        target: z.number(),
        target_display: text,
        warning: number,
        warning_display: text,
      }),
    ),
    query: z.object({ numerator: text, denominator: text }).nullish(),
    sli_specification: z
      .object({
        time_slice: z
          .object({
            comparator: z.string(),
            threshold: z.number(),
            query_interval_seconds: number,
            query: z.object({
              formulas: list(z.object({ formula: z.string() })),
              queries: metricQueries,
            }),
          })
          .nullish(),
        count: z
          .object({
            good_events_formula: formula,
            total_events_formula: formula,
            bad_events_formula: formula,
            queries: metricQueries,
          })
          .nullish(),
      })
      .nullish(),
    created_at: number,
    modified_at: number,
  })
  .transform((slo): DatadogSlo => {
    const slice = slo.sli_specification?.time_slice
    const count = slo.sli_specification?.count
    const formulas = {
      "Good events": count?.good_events_formula?.formula,
      "Total events": count?.total_events_formula?.formula,
      "Bad events": count?.bad_events_formula?.formula,
    }
    const legacy = {
      "Good events": slo.query?.numerator,
      "Total events": slo.query?.denominator,
    }
    const isoTime = (seconds: number | null) =>
      seconds === null ? null : new Date(seconds * 1000).toISOString()
    return {
      id: slo.id,
      name: slo.name,
      description: slo.description,
      type: slo.type,
      tags: slo.tags,
      groups: slo.groups,
      monitorIds: slo.monitor_ids.map(String),
      targets: slo.thresholds.map((threshold) => ({
        timeframe: threshold.timeframe,
        target: threshold.target_display ?? String(threshold.target),
        warning:
          threshold.warning_display ??
          (threshold.warning === null ? null : String(threshold.warning)),
      })),
      // The legacy query repeats the count, so it shows only without one.
      indicator: slice
        ? [
            `${slice.query.formulas.map((item) => item.formula).join(", ")} ${slice.comparator} ${slice.threshold}${
              slice.query_interval_seconds
                ? `, in slices of ${slice.query_interval_seconds} seconds`
                : ""
            }`,
          ]
        : Object.entries(count ? formulas : legacy).flatMap(([name, value]) =>
            value ? [`${name}: ${value}`] : [],
          ),
      queries: (slice?.query.queries ?? count?.queries ?? []).flatMap(
        ({ name, query }) => (query ? [{ name: name ?? "query", query }] : []),
      ),
      createdAt: isoTime(slo.created_at),
      updatedAt: isoTime(slo.modified_at),
    }
  })

/**
 * The service level objectives with one tag.
 * https://docs.datadoghq.com/api/latest/service-level-objectives/get-all-slos/
 */
export function listDatadogSlos(
  access: DatadogAccess,
  tag: string,
): Promise<DatadogSlo[]> {
  return readList(access, {
    path: "/api/v1/slo",
    scope: "slos_read",
    what: "SLOs",
    schema: z
      .object({
        data: z.array(sloSchema),
        metadata: z
          .object({
            page: z.object({ total_filtered_count: number }).nullish(),
          })
          .nullish(),
      })
      .transform(({ data, metadata }) => ({
        items: data,
        total: metadata?.page?.total_filtered_count,
      })),
    search: ({ offset }) => ({
      tags_query: tag,
      limit: "200",
      offset: String(offset),
    }),
  })
}

const notebookSchema = z
  .object({
    data: z.object({
      attributes: z.object({
        name: z.string(),
        metadata: z.object({ type: text }).nullish(),
        created: text,
        modified: text,
        cells: list(
          z.object({
            attributes: z.object({
              definition: z.object({ type: z.string(), text, title: text }),
            }),
          }),
        ),
      }),
    }),
  })
  .transform(({ data: { attributes } }): Omit<DatadogNotebook, "id"> => ({
    name: attributes.name,
    type: attributes.metadata?.type ?? null,
    cells: attributes.cells.map((cell) => cell.attributes.definition),
    createdAt: attributes.created,
    updatedAt: attributes.modified,
  }))

/**
 * One notebook with its cells, or `not_found`. The v2 read of a notebook is
 * a preview, so this is the v1 read.
 * https://docs.datadoghq.com/api/latest/notebooks/get-a-notebook/
 */
export async function getDatadogNotebook(
  access: DatadogAccess,
  id: number,
): Promise<DatadogNotebook | "not_found"> {
  const notebook = await read(access, {
    path: `/api/v1/notebooks/${id}`,
    scope: "notebooks_read",
    what: "a notebook",
    schema: notebookSchema,
  })
  // The id is a path segment, so it is the one of the scope.
  return notebook === "not_found" ? notebook : { ...notebook, id: String(id) }
}

/** A token check for a source, without a read of content. */
export async function assertDatadogToken(access: DatadogAccess): Promise<void> {
  if (!(await tokenWorks(access, Number.POSITIVE_INFINITY)))
    throw new DatadogUnauthorizedError()
}

/**
 * Check that Datadog accepts the token on this site, and that the token has
 * each scope. Gives the Datadog organization of the token, or the reason to
 * show the admin. Datadog shows the scopes of a token only to an admin scope,
 * so the check makes one small read with each scope.
 */
export async function verifyDatadogAccess(
  access: DatadogAccess,
): Promise<
  | { ok: true; organization: { id: string; name: string } }
  | { ok: false; error: string }
> {
  const { maxWaitMs } = INTERACTIVE
  try {
    if (!(await tokenWorks(access, maxWaitMs)))
      return {
        ok: false,
        error:
          "Datadog does not accept this access token on this site. Check the site and the token.",
      }
    const user = await send(access, "/api/v2/current_user", {}, maxWaitMs)
    if (user.status === 401 || user.status === 403)
      return {
        ok: false,
        error:
          "Datadog does not give the organization of this access token. Use a token of a service account or a person.",
      }
    if (!user.ok)
      throw new Error(`The Datadog organization read failed (${user.status})`)
    const { data, included } = await parseBody(
      user,
      z.object({
        data: z.object({
          relationships: z.object({
            org: z.object({ data: z.object({ id: z.string().min(1) }) }),
          }),
        }),
        included: list(
          z.object({
            id: text,
            type: text,
            attributes: z.object({ name: text }).nullish(),
          }),
        ),
      }),
      "the organization",
    )
    const id = data.relationships.org.data.id
    const missing: string[] = []
    for (const scope of DATADOG_REQUIRED_SCOPES) {
      const [path, search] = {
        apm_service_catalog_read: [
          "/api/v2/catalog/entity",
          { "page[limit]": "1" },
        ],
        monitors_read: ["/api/v1/monitor", { page: "0", page_size: "1" }],
        slos_read: ["/api/v1/slo", { limit: "1" }],
        notebooks_read: [
          "/api/v1/notebooks",
          { count: "1", include_cells: "false" },
        ],
      }[scope] as [string, Record<string, string>]
      const response = await send(access, path, search, maxWaitMs)
      response.body?.cancel().catch(() => {})
      if (response.status === 401 || response.status === 403)
        missing.push(scope)
      else if (!response.ok)
        throw new Error(`A Datadog scope check failed (${response.status})`)
    }
    if (missing.length)
      return {
        ok: false,
        error: `The access token cannot read all the content. Give the token, and the role of its owner, these permissions: ${missing.join(", ")}.`,
      }
    const name = included.find((item) => item.type === "orgs" && item.id === id)
      ?.attributes?.name
    return { ok: true, organization: { id, name: name?.trim() || id } }
  } catch (error) {
    if (error instanceof DatadogRateLimitedError)
      return {
        ok: false,
        error: DATADOG_BUSY,
      }
    throw error
  }
}

/**
 * The teams, services, and notebooks for the scope picker: at most 1,000
 * services and 1,000 notebooks. A team is an owner of a listed service. A
 * name that a source file cannot hold is left out.
 */
export async function listDatadogCatalog(access: DatadogAccess): Promise<{
  teams: string[]
  services: string[]
  notebooks: Array<{ id: number; name: string }>
}> {
  const maxPages = 10
  /**
   * The pages of a picker list, up to a cap: a shorter list is not a delete
   * here, and the source file takes each other name.
   */
  const pages = async <T>(
    input: Omit<Read<T[]>, "search" | "maxWaitMs">,
    search: (offset: number) => Record<string, string>,
  ): Promise<T[]> => {
    const items: T[] = []
    for (let page = 0; page < maxPages; page += 1) {
      const got = await read(access, {
        ...input,
        ...INTERACTIVE,
        search: search(page * 100),
      })
      if (got === "not_found" || got.length === 0) return items
      items.push(...got)
      if (got.length < 100) return items
    }
    return items
  }
  const services = await pages(
    {
      path: "/api/v2/catalog/entity",
      scope: "apm_service_catalog_read",
      what: "services",
      schema: servicePageSchema.transform((page) => page.items),
    },
    (offset) => ({
      "filter[kind]": "service",
      include: "schema",
      "page[limit]": "100",
      "page[offset]": String(offset),
    }),
  )
  const notebooks = await pages(
    {
      path: "/api/v1/notebooks",
      scope: "notebooks_read",
      what: "notebooks",
      schema: z
        .object({
          data: z.array(
            z.object({
              id: z.number().int().positive(),
              attributes: z.object({ name: z.string() }),
            }),
          ),
        })
        .transform(({ data }) =>
          data.map(({ id, attributes }) => ({ id, name: attributes.name })),
        ),
    },
    (offset) => ({
      include_cells: "false",
      sort_field: "name",
      sort_dir: "asc",
      count: "100",
      start: String(offset),
    }),
  )
  /** One entry for each name, in any case, in the order of the alphabet. */
  const unique = (values: string[]) =>
    [
      ...new Map(
        values
          .filter((value) => datadogNameSchema.safeParse(value).success)
          .map((value) => [value.toLowerCase(), value]),
      ).values(),
    ].sort((a, b) => a.localeCompare(b))
  return {
    teams: unique(services.flatMap((service) => service.owners)),
    services: unique(services.map((service) => service.name)),
    notebooks,
  }
}
