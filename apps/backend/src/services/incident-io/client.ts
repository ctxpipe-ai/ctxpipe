import { z } from "zod"

import { assertNotInOrgDbContext } from "../../db/client.js"
import {
  INCIDENT_IO_REQUIRED_ROLES,
  incidentIoIdSchema,
} from "../../domain/workspace-sources/providers/incident-io.js"
import { readBoundedJson } from "../connectors/bounded-json.js"
import type {
  IncidentIoCatalogEntry,
  IncidentIoFollowUp,
  IncidentIoIncident,
  IncidentIoPostmortem,
} from "./converter.js"

/** An answer of incident.io that is not a success. It holds no answer text. */
export class IncidentIoStatusError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
  ) {
    super(`incident.io ${path} failed (${status})`)
    this.name = "IncidentIoStatusError"
  }
}

/** incident.io does not accept the API key any more: the fix is a reconnect. */
export class IncidentIoUnauthorizedError extends IncidentIoStatusError {
  constructor(path: string) {
    super(path, 401)
    this.name = "IncidentIoUnauthorizedError"
  }
}

/**
 * Parse an answer. The error names only the fields that are wrong, never a
 * value: an answer can hold the text of an incident.
 */
function parseAnswer<T extends z.ZodTypeAny>(
  path: string,
  schema: T,
  value: unknown,
): z.infer<T> {
  const parsed = schema.safeParse(value)
  if (parsed.success) return parsed.data
  const fields = [
    ...new Set(
      parsed.error.issues.map((issue) =>
        issue.path.filter((key) => typeof key === "string").join("."),
      ),
    ),
  ]
  throw new Error(
    `ctxpipe cannot read the incident.io ${path} answer: ${fields.slice(0, 5).join(", ")}`,
  )
}

/**
 * One GET request. On a rate limit, wait for `Retry-After` and send the same
 * request again, so that the sync still succeeds. An `interactive` request
 * (an admin waits for it) retries one time and waits at most 5 seconds.
 */
async function incidentIoGet<T extends z.ZodTypeAny>(
  apiKey: string,
  request: {
    /** The path for the request. */
    path: string
    /** The path for an error, with no id in it. Default: `path`. */
    name?: string
    query?: Array<[string, string]>
    interactive?: boolean
  },
  schema: T,
): Promise<z.infer<T>> {
  assertNotInOrgDbContext()
  const name = request.name ?? request.path
  const maxRetries = request.interactive ? 1 : 8
  const maxWaitSeconds = request.interactive ? 5 : 60
  const url = new URL(request.path, "https://api.incident.io")
  for (const [key, value] of request.query ?? [])
    url.searchParams.append(key, value)
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(30_000),
      // The API key must go only to this host: a redirect is an error.
      redirect: "error",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${apiKey}`,
      },
    })
    if (response.ok)
      return parseAnswer(
        name,
        schema,
        await readBoundedJson(response, 32 * 1024 * 1024).catch(
          (error: unknown) => {
            // The message of a parser error quotes the answer, which can hold
            // the text of a private incident.
            if (error instanceof SyntaxError)
              throw new Error(`incident.io ${name} gave no valid JSON`)
            throw error
          },
        ),
      )
    await response.body?.cancel()
    if (response.status === 401) throw new IncidentIoUnauthorizedError(name)
    if (response.status !== 429 || attempt >= maxRetries)
      throw new IncidentIoStatusError(name, response.status)
    const retryAfter = Number(response.headers.get("retry-after"))
    const seconds =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter
        : Math.min(2 ** attempt, 30)
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(seconds, maxWaitSeconds) * 1000),
    )
  }
}

const PAGE_SIZE = 250

/**
 * Read a list page by page until `onPage` gives false or the list ends. The
 * read fails when it cannot be sure that it saw the end: a page cap, a cursor
 * that comes back, or a full page with no paging data. A caller must not take
 * a partial list for a full one, because a missing item is a delete.
 */
async function readPages<T extends z.ZodTypeAny>(
  apiKey: string,
  request: {
    path: string
    query?: Array<[string, string]>
    /** The key of the rows in the answer. */
    rows: string
    maxPages: number
  },
  row: T,
  onPage: (rows: Array<z.infer<T>>) => boolean,
): Promise<void> {
  const schema = z
    .object({
      [request.rows]: z.array(row),
      pagination_meta: z.object({ after: z.string().nullish() }).nullish(),
    })
    .transform((answer) => ({
      rows: (answer as Record<string, unknown>)[request.rows] as Array<
        z.infer<T>
      >,
      paging: answer.pagination_meta as { after?: string | null } | null,
    }))
  const seen = new Set<string>()
  let after: string | null = null
  for (let page = 0; page < request.maxPages; page += 1) {
    const answer: {
      rows: Array<z.infer<T>>
      paging: { after?: string | null } | null
    } = await incidentIoGet(
      apiKey,
      {
        path: request.path,
        query: [
          ...(request.query ?? []),
          ["page_size", String(PAGE_SIZE)],
          ...(after ? ([["after", after]] as Array<[string, string]>) : []),
        ],
      },
      schema,
    )
    if (!answer.paging && answer.rows.length >= PAGE_SIZE)
      throw new Error(`incident.io ${request.path} gave no paging data`)
    after = answer.paging?.after ?? null
    // Before `onPage` can stop the read: a page that came two times must not
    // fill the limit of the caller.
    if (after && seen.has(after))
      throw new Error(
        `incident.io ${request.path} gave the same page cursor two times`,
      )
    if (!onPage(answer.rows) || !after) return
    seen.add(after)
  }
  throw new Error(
    `incident.io ${request.path} has more than ${request.maxPages} pages`,
  )
}

/**
 * Check a pasted API key: give the slug of its organization, or a message for
 * the user. The key must have each permission that the sync needs, and no
 * permission that can write. `global_access` reads private incidents: ctxpipe
 * accepts the key and leaves these incidents out.
 */
export async function verifyIncidentIoApiKey(
  apiKey: string,
): Promise<
  { ok: true; organizationSlug: string } | { ok: false; error: string }
> {
  let identity: {
    dashboard_url: string
    roles: string[]
    team_roles?: string[] | null
  }
  try {
    identity = (
      await incidentIoGet(
        apiKey,
        { path: "/v1/identity", interactive: true },
        z.object({
          identity: z.object({
            dashboard_url: z.string(),
            roles: z.array(z.string()),
            team_roles: z.array(z.string()).nullish(),
          }),
        }),
      )
    ).identity
  } catch (error) {
    if (error instanceof IncidentIoUnauthorizedError)
      return { ok: false, error: "incident.io does not accept this API key" }
    throw error
  }
  const nextStep = `Create a key with only ${INCIDENT_IO_REQUIRED_ROLES.map(({ name }) => name).join(" and ")}, and paste it here.`
  const missing = INCIDENT_IO_REQUIRED_ROLES.filter(
    ({ role }) => !identity.roles.includes(role),
  )
  if (missing.length)
    return {
      ok: false,
      error: `The incident.io API key does not have these permissions: ${missing.map(({ name }) => name).join(", ")}. ${nextStep}`,
    }
  const allowed: string[] = [
    ...INCIDENT_IO_REQUIRED_ROLES.map(({ role }) => role),
    "global_access",
  ]
  const extra = [
    ...identity.roles.filter((role) => !allowed.includes(role)),
    ...(identity.team_roles ?? []),
  ]
  if (extra.length)
    return {
      ok: false,
      error: `The incident.io API key has permissions that ctxpipe does not need: ${[...new Set(extra)].join(", ")}. ${nextStep}`,
    }
  const organizationSlug =
    /^https:\/\/app\.incident\.io\/([A-Za-z0-9_-]{1,100})\/?$/.exec(
      identity.dashboard_url,
    )?.[1]
  if (!organizationSlug)
    return {
      ok: false,
      error: "incident.io did not give the organization of this API key",
    }
  return { ok: true, organizationSlug }
}

export type IncidentIoSeverity = { id: string; name: string; rank: number }

/** The severities of the organization, the most severe one first. */
export async function listIncidentIoSeverities(
  apiKey: string,
  options: { interactive?: boolean } = {},
): Promise<IncidentIoSeverity[]> {
  const { severities } = await incidentIoGet(
    apiKey,
    { path: "/v1/severities", ...options },
    z.object({
      severities: z.array(
        z.object({
          id: incidentIoIdSchema,
          name: z.string(),
          rank: z.number(),
        }),
      ),
    }),
  )
  return severities.sort((a, b) => b.rank - a.rank)
}

/** A time that goes into front matter and text: no other text may pass. */
const time = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/,
  )

const externalIssue = z
  .object({ issue_name: z.string(), issue_permalink: z.string() })
  .nullish()
  .transform((issue) =>
    issue ? { name: issue.issue_name, url: issue.issue_permalink } : null,
  )

const publicIncident = z
  .object({
    id: incidentIoIdSchema,
    // The reference is the file name.
    reference: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
    name: z.string(),
    summary: z.string().nullish(),
    permalink: z.string().nullish(),
    created_at: time,
    updated_at: time,
    severity: z.object({ id: z.string(), name: z.string() }),
    incident_status: z.object({ name: z.string(), category: z.string() }),
    incident_type: z.object({ name: z.string() }).nullish(),
    incident_timestamp_values: z
      .array(
        z.object({
          incident_timestamp: z.object({ name: z.string() }),
          value: z.object({ value: time.nullish() }).nullish(),
        }),
      )
      .nullish(),
    incident_role_assignments: z.array(
      z.object({
        role: z.object({ role_type: z.string() }),
        assignee: z.object({ name: z.string() }).nullish(),
      }),
    ),
    custom_field_entries: z.array(
      z.object({
        values: z.array(
          z.object({
            value_catalog_entry: z.object({ id: z.string() }).nullish(),
          }),
        ),
      }),
    ),
    team_ids: z.array(z.string()).nullish(),
    external_issue_reference: externalIssue,
  })
  .transform((incident): IncidentIoIncident => ({
    id: incident.id,
    reference: incident.reference,
    name: incident.name,
    summary: incident.summary ?? "",
    url: incident.permalink ?? null,
    createdAt: incident.created_at,
    updatedAt: incident.updated_at,
    severity: incident.severity,
    status: incident.incident_status.name,
    statusCategory: incident.incident_status.category,
    type: incident.incident_type?.name ?? null,
    times: (incident.incident_timestamp_values ?? []).flatMap((entry) =>
      entry.value?.value
        ? [{ name: entry.incident_timestamp.name, at: entry.value.value }]
        : [],
    ),
    leads: incident.incident_role_assignments.flatMap((assignment) =>
      assignment.role.role_type === "lead" && assignment.assignee
        ? [assignment.assignee.name]
        : [],
    ),
    catalogEntryIds: incident.custom_field_entries.flatMap((entry) =>
      entry.values.flatMap((value) => value.value_catalog_entry?.id ?? []),
    ),
    teamIds: incident.team_ids ?? [],
    ticket: incident.external_issue_reference,
  }))

/**
 * The newest 500 public incidents of a severity since `since`.
 * The API has no visibility filter. An incident that is not `public` becomes
 * null before its other fields are read, so it cannot reach a file, an error,
 * or a count. Test incidents are out by default, and triage, declined,
 * canceled, and merged incidents are not outages.
 */
export async function listIncidentIoIncidents(input: {
  apiKey: string
  severityId: string
  since: Date
}): Promise<IncidentIoIncident[]> {
  const limit = 500
  const incidents: IncidentIoIncident[] = []
  await readPages(
    input.apiKey,
    {
      path: "/v2/incidents",
      rows: "incidents",
      maxPages: 40,
      query: [
        ["severity[one_of]", input.severityId],
        ["created_at[gte]", input.since.toISOString().slice(0, 10)],
        ...["live", "learning", "paused", "closed"].map(
          (category): [string, string] => ["status_category[one_of]", category],
        ),
        ["sort_by", "created_at_newest_first"],
      ],
    },
    z.preprocess(
      (value) =>
        (value as { visibility?: unknown } | null)?.visibility === "public"
          ? value
          : null,
      publicIncident.nullable(),
    ),
    (rows) => {
      // The filter of the API takes only a date, so it gives up to a day more.
      for (const row of rows)
        if (row && Date.parse(row.createdAt) >= input.since.getTime())
          incidents.push(row)
      return incidents.length < limit
    },
  )
  return incidents.slice(0, limit)
}

/**
 * The follow-ups since `since`, by incident id. A follow-up is never older
 * than its incident, so this one list has each follow-up of the incidents
 * since that time. A caller reads only the ids of its public incidents.
 */
export async function listIncidentIoFollowUps(input: {
  apiKey: string
  since: Date
}): Promise<Map<string, IncidentIoFollowUp[]>> {
  const byIncident = new Map<string, IncidentIoFollowUp[]>()
  await readPages(
    input.apiKey,
    {
      path: "/v3/follow_ups",
      rows: "follow_ups",
      maxPages: 200,
      query: [["created_at[gte]", input.since.toISOString().slice(0, 10)]],
    },
    z.object({
      incident_id: z.string(),
      title: z.string(),
      description: z.string().nullish(),
      status: z.string(),
      priority: z.object({ name: z.string() }).nullish(),
      assignee: z.object({ name: z.string() }).nullish(),
      external_issue_reference: externalIssue,
    }),
    (rows) => {
      for (const row of rows) {
        if (row.status === "deleted") continue
        const list = byIncident.get(row.incident_id) ?? []
        list.push({
          title: row.title,
          description: row.description ?? "",
          status: row.status,
          priority: row.priority?.name ?? null,
          assignee: row.assignee?.name ?? null,
          ticket: row.external_issue_reference,
        })
        byIncident.set(row.incident_id, list)
      }
      return true
    },
  )
  return byIncident
}

/** The post-mortem documents since `since`, by incident id, with no content. */
export async function listIncidentIoPostmortems(input: {
  apiKey: string
  since: Date
}): Promise<Map<string, IncidentIoPostmortem[]>> {
  const byIncident = new Map<string, IncidentIoPostmortem[]>()
  const since = input.since.toISOString().slice(0, 10)
  await readPages(
    input.apiKey,
    {
      path: "/v1/postmortem_documents",
      rows: "postmortem_documents",
      maxPages: 200,
      query: [["sort_by", "created_at_newest_first"]],
    },
    z.object({
      id: incidentIoIdSchema,
      incident_id: z.string(),
      title: z.string(),
      status: z.string(),
      type: z.string(),
      document_url: z.string(),
      created_at: time,
      updated_at: z.string(),
    }),
    (rows) => {
      for (const row of rows) {
        const list = byIncident.get(row.incident_id) ?? []
        list.push({
          id: row.id,
          title: row.title,
          status: row.status,
          inApp: row.type === "in_app",
          url: row.document_url,
          updatedAt: row.updated_at,
        })
        byIncident.set(row.incident_id, list)
      }
      const last = rows.at(-1)
      return !last || last.created_at.slice(0, 10) >= since
    },
  )
  return byIncident
}

/** The content of one post-mortem document as Markdown. */
export async function getIncidentIoPostmortemContent(input: {
  apiKey: string
  documentId: string
}): Promise<string> {
  return (
    await incidentIoGet(
      input.apiKey,
      {
        path: `/v1/postmortem_documents/${encodeURIComponent(input.documentId)}/content`,
        name: "/v1/postmortem_documents/{id}/content",
      },
      z.object({ markdown: z.string() }),
    )
  ).markdown
}

/** The services and teams of the catalog, by catalog entry id. */
export async function listIncidentIoCatalog(
  apiKey: string,
): Promise<Map<string, IncidentIoCatalogEntry>> {
  const { catalog_types: types } = await incidentIoGet(
    apiKey,
    { path: "/v3/catalog_types" },
    z.object({
      catalog_types: z.array(
        z.object({
          id: incidentIoIdSchema,
          categories: z.array(z.string()),
          is_team_type: z.boolean().nullish(),
          schema: z.object({
            attributes: z.array(
              z.object({ id: z.string(), name: z.string(), mode: z.string() }),
            ),
          }),
        }),
      ),
    }),
  )
  const value = z.object({ label: z.string() })
  const entries = new Map<string, IncidentIoCatalogEntry>()
  for (const type of types) {
    const isTeam = type.is_team_type || type.categories.includes("team")
    if (!isTeam && !type.categories.includes("service")) continue
    // A backlink, a path, and a dynamic value come from other entries.
    const attributes = type.schema.attributes.filter(
      ({ mode }) => !["backlink", "path", "dynamic"].includes(mode),
    )
    await readPages(
      apiKey,
      {
        path: "/v3/catalog_entries",
        rows: "catalog_entries",
        maxPages: 200,
        query: [["catalog_type_id", type.id]],
      },
      z.object({
        id: z.string(),
        name: z.string(),
        attribute_values: z.record(
          z.string(),
          z.object({
            value: value.nullish(),
            array_value: z.array(value).nullish(),
          }),
        ),
      }),
      (rows) => {
        for (const row of rows)
          entries.set(row.id, {
            name: row.name,
            kind: isTeam ? "team" : "service",
            attributes: attributes.flatMap(({ id, name }) => {
              const found = row.attribute_values[id]
              const text = [
                ...(found?.value ? [found.value] : []),
                ...(found?.array_value ?? []),
              ]
                .map((entry) => entry.label)
                .filter(Boolean)
                .join(", ")
              return text ? [{ name, value: text }] : []
            }),
          })
        return true
      },
    )
  }
  return entries
}

/** The catalog entry id of each team, by team id. The members are not read. */
export async function listIncidentIoTeams(
  apiKey: string,
): Promise<Map<string, string>> {
  const teams = new Map<string, string>()
  await readPages(
    apiKey,
    { path: "/v3/teams", rows: "teams", maxPages: 200 },
    z.object({ id: z.string(), catalog_entry: z.object({ id: z.string() }) }),
    (rows) => {
      for (const row of rows) teams.set(row.id, row.catalog_entry.id)
      return true
    },
  )
  return teams
}
