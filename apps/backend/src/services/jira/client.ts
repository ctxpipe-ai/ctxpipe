import { z } from "zod"

import { assertNotInOrgDbContext } from "../../db/client.js"
import {
  type ConnectorAssetBudget,
  type ConnectorAssetDownloadResult,
  downloadConnectorAsset,
} from "../connectors/assets.js"
import { readBoundedJson } from "../connectors/bounded-json.js"

/*
 * The Jira Cloud REST API v3, read as the Forge app (ADR-083).
 * https://developer.atlassian.com/cloud/jira/platform/rest/v3/
 */

/** Jira refuses the app system token (401), also after a reload of it. */
export class JiraUnauthorizedError extends Error {
  constructor() {
    super("Jira does not accept the token of the ctxpipe app")
    this.name = "JiraUnauthorizedError"
  }
}

export type JiraApi = {
  /** The API base URL of the site, with no slash at the end. */
  baseUrl: string
  token: () => string
  /**
   * Read the token again: Forge sends a new one each hour, and a token lives
   * at most four hours. False when the token did not change.
   */
  reloadToken: () => Promise<boolean>
  /**
   * The most time that one request waits for a rate limit. A sync waits for
   * the hourly quota of Jira. A request of a browser waits a short time.
   */
  maxWaitMs?: number
}

/** The quota of an app starts again each hour, so a longer wait has no use. */
const JIRA_SYNC_MAX_WAIT_MS = 65 * 60 * 1000
/** The most bytes of one answer. A page of 100 issues is far below it. */
const JIRA_MAX_RESPONSE_BYTES = 64 * 1024 * 1024

/** Issues in one page of a search, and in one bulk fetch with comments. */
const JIRA_ISSUE_PAGE_SIZE = 100

function retryDelayMs(response: Response, attempt: number): number {
  const seconds = Number(response.headers.get("retry-after"))
  return Number.isFinite(seconds) && seconds > 0
    ? seconds * 1000
    : 500 * 2 ** attempt
}

/**
 * One request. On a rate limit or a server error, it waits and sends the same
 * request again, so that the pages that the sync has stay good.
 */
async function jiraRequest(
  api: JiraApi,
  path: string,
  body?: Record<string, unknown>,
): Promise<Response> {
  assertNotInOrgDbContext()
  const maxWaitMs = api.maxWaitMs ?? JIRA_SYNC_MAX_WAIT_MS
  let waitedMs = 0
  let reloaded = false
  for (let attempt = 0; ; attempt += 1) {
    // No redirect: the token stays on the Atlassian API host.
    const response = await fetch(`${api.baseUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${api.token()}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(Math.min(60_000, maxWaitMs)),
    }).catch((error: unknown) => {
      // The cause can name the host of the site, and a log shows each cause.
      const { name, cause } = error as {
        name?: string
        cause?: { code?: unknown }
      }
      throw new Error(
        `Jira did not answer (${typeof cause?.code === "string" ? cause.code : (name ?? "unknown error")})`,
      )
    })
    if (response.status === 401) {
      if (!reloaded && (await api.reloadToken())) {
        reloaded = true
        continue
      }
      throw new JiraUnauthorizedError()
    }
    if (response.status !== 429 && response.status < 500) return response
    const delayMs = retryDelayMs(response, attempt)
    if (attempt >= 4 || waitedMs + delayMs > maxWaitMs) return response
    waitedMs += delayMs
    await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
}

async function readJson<T>(
  response: Response,
  schema: z.ZodType<T>,
  what: string,
): Promise<T> {
  // The answer text can hold issue content, so the error has only the status.
  if (!response.ok) throw new Error(`Jira ${what} failed (${response.status})`)
  return schema.parse(await readBoundedJson(response, JIRA_MAX_RESPONSE_BYTES))
}

const named = z.object({ name: z.string() }).nullish()
const user = z.object({ displayName: z.string().nullish() }).nullish()
const time = z.string().nullish()

const commentSchema = z.object({
  id: z.string(),
  author: user,
  body: z.unknown().optional(),
  created: time,
  updated: time,
  /** Set for a comment that only a group or a project role can see. */
  visibility: z.unknown().optional(),
  /** False for an internal comment of a service project. */
  jsdPublic: z.boolean().nullish(),
})
const commentPageSchema = z.object({
  comments: z.array(commentSchema).default([]),
  total: z.number().int().default(0),
})

const linkedIssue = z.object({ key: z.string() }).nullish()

// Only the fields that the files show. Zod drops the rest, so an email
// address or an avatar of a person never reaches a file.
const issueSchema = z.object({
  id: z.string(),
  key: z.string(),
  fields: z
    .object({
      project: z.object({
        id: z.string(),
        key: z.string(),
        projectTypeKey: z.string().nullish(),
      }),
      summary: z.string().nullish(),
      description: z.unknown().optional(),
      issuetype: named,
      status: named,
      resolution: named,
      priority: named,
      labels: z.array(z.string()).nullish(),
      components: z.array(z.object({ name: z.string() })).nullish(),
      fixVersions: z.array(z.object({ name: z.string() })).nullish(),
      parent: linkedIssue,
      issuelinks: z
        .array(
          z.object({
            type: z.object({
              inward: z.string().nullish(),
              outward: z.string().nullish(),
            }),
            inwardIssue: linkedIssue,
            outwardIssue: linkedIssue,
          }),
        )
        .nullish(),
      reporter: user,
      assignee: user,
      created: time,
      updated: time,
      resolutiondate: time,
      duedate: time,
      /** The security level. An issue with one stays out of the mirror. */
      security: z.unknown().optional(),
      /** The roles that can see an issue of a team-managed project. */
      issuerestriction: z.unknown().optional(),
      comment: commentPageSchema.nullish(),
      attachment: z
        .array(
          z.object({
            id: z.string(),
            filename: z.string(),
            size: z.number().nullish(),
            created: time,
          }),
        )
        .nullish(),
    })
    .loose(),
})
export type JiraIssue = z.infer<typeof issueSchema>
export type JiraComment = z.infer<typeof commentSchema>

const ISSUE_FIELDS = Object.keys(issueSchema.shape.fields.shape)

/** The fields of a site that the sync reads by id. */
export type JiraFields = {
  /** The Sprint field. Its id differs in each site. */
  sprintId: string | null
  /** The display name of each custom field, by id. */
  names: ReadonlyMap<string, string>
}

/** The custom fields of the site, in one request. */
export async function readJiraFields(api: JiraApi): Promise<JiraFields> {
  const fields = await readJson(
    await jiraRequest(api, "/rest/api/3/field"),
    z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        custom: z.boolean().nullish(),
        schema: z.object({ custom: z.string().nullish() }).nullish(),
      }),
    ),
    "field list",
  )
  const custom = fields.filter((field) => field.custom)
  return {
    sprintId:
      custom.find(
        (field) =>
          field.schema?.custom === "com.pyxis.greenhopper.jira:gh-sprint",
      )?.id ?? null,
    names: new Map(custom.map((field) => [field.id, field.name])),
  }
}

/** The custom fields that a source can select, for the scope picker. */
export async function listJiraCustomFields(
  api: JiraApi,
): Promise<Array<{ id: string; name: string }>> {
  const { sprintId, names } = await readJiraFields(api)
  return [...names]
    .filter(([id]) => id !== sprintId)
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** The address of the site for links, for example `https://acme.atlassian.net`. */
export async function readJiraSiteUrl(api: JiraApi): Promise<string> {
  const { baseUrl } = await readJson(
    await jiraRequest(api, "/rest/api/3/serverInfo"),
    z.object({ baseUrl: z.string() }),
    "site read",
  )
  const url = new URL(baseUrl)
  if (url.protocol !== "https:")
    throw new Error("The Jira site has no https URL")
  return url.origin
}

const projectSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  projectTypeKey: z.string().nullish(),
  lead: user,
})
export type JiraProject = z.infer<typeof projectSchema>

/** A service project holds requests of customers, so no source selects it. */
export const isJiraServiceProject = (
  project: Pick<JiraProject, "projectTypeKey">,
) => project.projectTypeKey === "service_desk"

/**
 * One project with its lead. Jira also finds a project by a key that it had
 * before, so the caller compares the key.
 */
export async function getJiraProject(
  api: JiraApi,
  key: string,
): Promise<JiraProject | "not_found"> {
  const response = await jiraRequest(
    api,
    `/rest/api/3/project/${encodeURIComponent(key)}`,
  )
  if (response.status === 404 || response.status === 403) return "not_found"
  return readJson(response, projectSchema, "project read")
}

/** The projects that a source can select, for the scope picker. */
export async function listJiraProjects(
  api: JiraApi,
): Promise<Array<{ key: string; name: string }>> {
  const projects: JiraProject[] = []
  for (;;) {
    const { values, isLast } = await readJson(
      await jiraRequest(
        api,
        `/rest/api/3/project/search?startAt=${projects.length}&maxResults=100&orderBy=key`,
      ),
      z.object({
        values: z.array(projectSchema).default([]),
        isLast: z.boolean().nullish(),
      }),
      "project list",
    )
    projects.push(...values)
    if (isLast !== false || !values.length) break
  }
  return projects
    .filter((project) => !isJiraServiceProject(project))
    .map(({ key, name }) => ({ key, name }))
}

const issueFields = (fields: JiraFields, customFields: readonly string[]) => [
  ...ISSUE_FIELDS,
  ...new Set([...(fields.sprintId ? [fields.sprintId] : []), ...customFields]),
]

const isCut = (issue: JiraIssue) => {
  const page = issue.fields.comment
  return Boolean(page && page.total > page.comments.length)
}

async function bulkFetch(
  api: JiraApi,
  issueIds: readonly string[],
  fields: readonly string[],
): Promise<JiraIssue[]> {
  const { issues } = await readJson(
    await jiraRequest(api, "/rest/api/3/issue/bulkfetch", {
      issueIdsOrKeys: issueIds,
      fields,
    }),
    z.object({ issues: z.array(issueSchema).default([]) }),
    "issue bulk fetch",
  )
  return issues
}

/** Each comment of one issue, by page. */
async function listComments(
  api: JiraApi,
  issueId: string,
): Promise<JiraComment[]> {
  const comments: JiraComment[] = []
  for (;;) {
    const next = await readJson(
      await jiraRequest(
        api,
        `/rest/api/3/issue/${encodeURIComponent(issueId)}/comment?startAt=${comments.length}&maxResults=100&orderBy=created`,
      ),
      commentPageSchema,
      "comment list",
    )
    comments.push(...next.comments)
    if (!next.comments.length || comments.length >= next.total) break
  }
  return comments
}

/**
 * Give each issue all its comments. A search returns only some comments of an
 * issue, and `total` tells how many it has. One bulk fetch reads the comments
 * of all cut issues of a page. An issue that is still cut has a long list, so
 * its next requests are the pages of that list.
 */
async function withAllComments(
  api: JiraApi,
  issues: readonly JiraIssue[],
  source: "search" | "bulk",
): Promise<JiraIssue[]> {
  const cut = source === "search" ? issues.filter(isCut) : []
  const bulk = new Map(
    cut.length
      ? (
          await bulkFetch(
            api,
            cut.map((issue) => issue.id),
            ["project", "comment"],
          )
        ).map((issue) => [issue.id, issue.fields.comment])
      : [],
  )
  const complete: JiraIssue[] = []
  for (const issue of issues) {
    const comment = bulk.get(issue.id) ?? issue.fields.comment
    const read = { ...issue, fields: { ...issue.fields, comment } }
    if (isCut(read)) {
      const comments = await listComments(api, issue.id)
      read.fields.comment = { comments, total: comments.length }
    }
    complete.push(read)
  }
  return complete
}

/**
 * True when a restriction names a role. Jira also gives the field for an issue
 * with no restriction, with an empty list. No Atlassian page documents the
 * shape, so each list with an entry counts, at any depth.
 */
const namesRole = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.length > 0
    : typeof value === "object" && value !== null
      ? Object.values(value).some(namesRole)
      : false

/** An issue that only some people can see stays out of the mirror. */
const isRestrictedJiraIssue = ({ fields }: JiraIssue) =>
  (fields.security !== null && fields.security !== undefined) ||
  namesRole(fields.issuerestriction)

/**
 * The newest issues of a project, one page at a time, with their comments. The
 * caller renders each page before the next one, so the raw answers of a large
 * project are never in memory together.
 */
export async function* listJiraProjectIssues(input: {
  api: JiraApi
  projectId: string
  fields: JiraFields
  customFields: readonly string[]
}): AsyncGenerator<JiraIssue[]> {
  const { api } = input
  const seen = new Set<string>()
  let nextPageToken: string | undefined
  for (;;) {
    const page = await readJson(
      await jiraRequest(api, "/rest/api/3/search/jql", {
        jql: `project = ${Number(input.projectId)} ORDER BY created DESC, key DESC`,
        fields: issueFields(input.fields, input.customFields),
        maxResults: JIRA_ISSUE_PAGE_SIZE,
        ...(nextPageToken ? { nextPageToken } : {}),
      }),
      z.object({
        issues: z.array(issueSchema).default([]),
        nextPageToken: z.string().nullish(),
      }),
      "issue search",
    )
    yield await withAllComments(
      api,
      page.issues.filter((issue) => !isRestrictedJiraIssue(issue)),
      "search",
    )
    if (!page.nextPageToken) return
    if (seen.has(page.nextPageToken))
      throw new Error("Jira gave the same page token two times")
    seen.add(page.nextPageToken)
    nextPageToken = page.nextPageToken
  }
}

/**
 * Issues by id, one page of 100 at a time, with their comments. Jira leaves out
 * an issue that is gone or that the app cannot see. Restricted issues and
 * requests of a service project are left out too.
 */
export async function* getJiraIssues(input: {
  api: JiraApi
  issueIds: readonly string[]
  fields: JiraFields
  customFields: readonly string[]
}): AsyncGenerator<JiraIssue[]> {
  for (let at = 0; at < input.issueIds.length; at += JIRA_ISSUE_PAGE_SIZE) {
    const read = await bulkFetch(
      input.api,
      input.issueIds.slice(at, at + JIRA_ISSUE_PAGE_SIZE),
      issueFields(input.fields, input.customFields),
    )
    yield await withAllComments(
      input.api,
      read.filter(
        (issue) =>
          !isRestrictedJiraIssue(issue) &&
          !isJiraServiceProject(issue.fields.project),
      ),
      "bulk",
    )
  }
}

/**
 * The bytes of an attachment. Jira answers with a redirect to its media host,
 * and the shared download sends the token only to the API host.
 */
export function downloadJiraAttachment(input: {
  api: JiraApi
  attachment: { id: string; filename: string }
  budget: ConnectorAssetBudget
}): Promise<ConnectorAssetDownloadResult> {
  const { api, attachment, budget } = input
  return downloadConnectorAsset({
    url: `${api.baseUrl}/rest/api/3/attachment/content/${encodeURIComponent(attachment.id)}`,
    budget,
    filename: attachment.filename,
    headers: { authorization: `Bearer ${api.token()}` },
    authenticatedHosts: [new URL(api.baseUrl).hostname],
  })
}
