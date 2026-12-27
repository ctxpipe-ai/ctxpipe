import { z } from "zod"

import type { Env } from "../../config/env.js"
import { assertNotInOrgDbContext } from "../../db/client.js"
import { azureDevOpsOrganizationSchema } from "../../domain/workspace-sources/providers/azure-devops.js"
import type { MicrosoftConnection } from "../../models/microsoft-connector.js"
import {
  createConnectorAssetBudget,
  downloadConnectorAsset,
} from "../connectors/assets.js"
import {
  ProviderAnswerTooLargeError,
  readBoundedBytes,
  readBoundedJson,
} from "../connectors/bounded-json.js"
import {
  MicrosoftUnauthorizedError,
  withMicrosoftToken,
} from "../microsoft-entra/access.js"
import type { MicrosoftProvider } from "../microsoft-entra/oauth.js"

/*
 * The REST API 7.1 of Azure DevOps Services, read as the person who connected
 * (ADR-089). https://learn.microsoft.com/en-us/rest/api/azure/devops/
 */

/**
 * The Entra id of Azure DevOps and the smallest permissions that read work
 * items, wikis, and the lists of organizations and projects.
 */
export const azureDevOpsProvider: MicrosoftProvider = {
  type: "azure-devops",
  label: "Azure DevOps",
  resource: "499b84ac-1321-427f-aa17-267ca6975798",
  permissions: ["vso.work", "vso.wiki", "vso.profile"],
}

/** The message holds no text from Azure DevOps, because it can name an item. */
export class AzureDevOpsApiError extends Error {
  constructor(readonly status: number) {
    super(`The Azure DevOps request failed (${status})`)
    this.name = "AzureDevOpsApiError"
  }

  get isRateLimit(): boolean {
    return this.status === 429
  }

  /** The person cannot read this, or it does not exist. */
  get isNoAccess(): boolean {
    return [401, 403, 404].includes(this.status)
  }
}

/** The access of one connection to Azure DevOps, shared by one sync. */
export type AzureDevOpsApi = {
  withToken: <T>(call: (token: string) => Promise<T>) => Promise<T>
  /** A person waits for the answer: one more try, and no long wait. */
  isInteractive: boolean
  /** Azure DevOps asked for no request before this time. */
  pausedUntil: number
}

export const azureDevOpsApi = (
  connection: MicrosoftConnection,
  env: Env,
  options: { isInteractive?: boolean } = {},
): AzureDevOpsApi => ({
  withToken: (call) =>
    withMicrosoftToken(azureDevOpsProvider, connection, env, call),
  isInteractive: options.isInteractive ?? false,
  pausedUntil: 0,
})

const JSON_MAX_BYTES = 64 * 1024 * 1024
/** The limits of Azure DevOps use a window of five minutes. */
const MAX_WAIT_MS = 5 * 60 * 1000

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const retryAfterMs = (response: Response) =>
  (Number(response.headers.get("retry-after")) || 0) * 1000

/** The target of a redirect to the file storage of Azure, or null. */
function storageUrlOf(response: Response): string | null {
  if (response.status < 300 || response.status >= 400) return null
  const target = response.headers.get("location") ?? ""
  return /^https:\/\/[a-z0-9-]+\.blob\.core\.windows\.net\//i.test(target)
    ? target
    : null
}

/**
 * One request. A rate limit and a server error get the same request again.
 * Azure DevOps also sends `Retry-After` with a good answer, and then the next
 * request waits
 * (https://learn.microsoft.com/en-us/azure/devops/integrate/concepts/rate-limits).
 */
async function request(
  api: AzureDevOpsApi,
  url: string,
  options: { body?: Record<string, unknown>; deadlineAt?: number } = {},
): Promise<Response> {
  assertNotInOrgDbContext()
  const { body, deadlineAt = Number.POSITIVE_INFINITY } = options
  /** Refuses a wait after the deadline. The next request then waits for it. */
  const waitFor = async (ms: number) => {
    if (Date.now() + ms >= deadlineAt)
      throw new Error("The deadline of the Azure DevOps request is over")
    await sleep(ms)
  }
  const maxRetries = api.isInteractive ? 1 : 5
  for (let attempt = 0; ; attempt += 1) {
    const pause = api.pausedUntil - Date.now()
    if (pause > 0) {
      if (api.isInteractive) throw new AzureDevOpsApiError(429)
      await waitFor(pause)
    }
    const response = await api
      .withToken(async (token) => {
        const answer = await fetch(url, {
          method: body ? "POST" : "GET",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${token}`,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          // A redirect must not take the token to another host.
          redirect: "manual",
          signal: AbortSignal.timeout(
            Math.max(1, Math.min(60_000, deadlineAt - Date.now())),
          ),
        })
        if (storageUrlOf(answer)) return answer
        // For a token that it does not accept, Azure DevOps also answers with
        // its sign-in page: a redirect, or a 203.
        if (
          answer.status === 401 ||
          answer.status === 203 ||
          (answer.status >= 300 && answer.status < 400)
        )
          throw new MicrosoftUnauthorizedError()
        return answer
      })
      .catch((error: unknown) => {
        // The new token is good, so this person has no access here.
        throw error instanceof MicrosoftUnauthorizedError
          ? new AzureDevOpsApiError(401)
          : error
      })
    const wait = retryAfterMs(response)
    if (response.ok || storageUrlOf(response)) {
      api.pausedUntil = Date.now() + Math.min(wait, MAX_WAIT_MS)
      return response
    }
    void response.body?.cancel().catch(() => {})
    const canRetry = response.status === 429 || response.status >= 500
    if (!canRetry || attempt >= maxRetries || wait > MAX_WAIT_MS)
      throw new AzureDevOpsApiError(response.status)
    const delay = wait || 2 ** attempt * 1000 + Math.random() * 1000
    if (response.status === 429 && Date.now() + delay >= deadlineAt)
      api.pausedUntil = Date.now() + delay
    await waitFor(api.isInteractive ? Math.min(delay, 2_000) : delay)
  }
}

/**
 * The URL of a request in an organization. The host is fixed. The parse of
 * the name also protects a caller that did not validate it, and each segment
 * is encoded.
 */
function orgUrl(
  organization: string,
  segments: readonly string[],
  query: Record<string, string> = {},
): string {
  const path = [azureDevOpsOrganizationSchema.parse(organization), ...segments]
  return `https://dev.azure.com/${path.map(encodeURIComponent).join("/")}?${new URLSearchParams({ "api-version": "7.1", ...query })}`
}

async function readJson<T>(
  schema: z.ZodType<T>,
  response: Response,
): Promise<T> {
  return schema.parse(await readBoundedJson(response, JSON_MAX_BYTES))
}

/** The names of the organizations that the person belongs to, sorted. */
export async function listAzureDevOpsOrganizations(
  api: AzureDevOpsApi,
): Promise<string[]> {
  const host = "https://app.vssps.visualstudio.com/_apis"
  const { id } = await readJson(
    z.object({ id: z.guid() }),
    await request(api, `${host}/profile/profiles/me?api-version=7.1`),
  )
  const { value } = await readJson(
    z.object({ value: z.array(z.object({ accountName: z.string() })) }),
    await request(api, `${host}/accounts?memberId=${id}&api-version=7.1`),
  )
  return value
    .map((account) => account.accountName.toLowerCase())
    .filter((name) => azureDevOpsOrganizationSchema.safeParse(name).success)
    .sort()
}

const projectSchema = z.object({ id: z.guid().toLowerCase(), name: z.string() })
type AzureDevOpsProject = z.infer<typeof projectSchema>

export async function listAzureDevOpsProjects(
  api: AzureDevOpsApi,
  organization: string,
): Promise<AzureDevOpsProject[]> {
  const projects = new Map<string, AzureDevOpsProject>()
  // An organization has at most 1,000 projects. A page that gives nothing new
  // is the end.
  for (;;) {
    const { value } = await readJson(
      z.object({ value: z.array(projectSchema) }),
      await request(
        api,
        orgUrl(organization, ["_apis", "projects"], {
          $top: "500",
          $skip: String(projects.size),
        }),
      ),
    )
    const before = projects.size
    for (const project of value) projects.set(project.id, project)
    if (projects.size === before) break
  }
  return [...projects.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** A project with its name of today, or null when the person cannot read it. */
export async function getAzureDevOpsProject(
  api: AzureDevOpsApi,
  organization: string,
  id: string,
): Promise<AzureDevOpsProject | null> {
  try {
    return await readJson(
      projectSchema,
      await request(api, orgUrl(organization, ["_apis", "projects", id])),
    )
  } catch (error) {
    if (error instanceof AzureDevOpsApiError && error.isNoAccess) return null
    throw error
  }
}

/**
 * A query stops at 20,000 results with no error
 * (https://learn.microsoft.com/en-us/azure/devops/organizations/settings/work/object-limits),
 * so each request asks for fewer, and the next one starts after its last id.
 */
const QUERY_PAGE_SIZE = 10_000

/**
 * The ids of the work items of a project, from the lowest, and the time of
 * Azure DevOps at the first page. `changedSince` gives only the later changes.
 */
export async function listWorkItemIds(
  api: AzureDevOpsApi,
  organization: string,
  projectId: string,
  changedSince?: string,
): Promise<{ ids: number[]; asOf: string }> {
  // The types of Azure Test Plans are not in the mirror.
  const testTypes = [
    "Test Case",
    "Test Plan",
    "Test Suite",
    "Shared Steps",
    "Shared Parameter",
  ]
  // The time comes from the config of the connection. It goes into a query.
  const since =
    changedSince &&
    ` AND [System.ChangedDate] >= '${z.iso.datetime().parse(changedSince)}'`
  const ids: number[] = []
  let asOf: string | undefined
  for (;;) {
    const page = await readJson(
      z.object({
        asOf: z.iso.datetime(),
        workItems: z.array(z.object({ id: z.number().int().positive() })),
      }),
      await request(
        api,
        orgUrl(organization, [projectId, "_apis", "wit", "wiql"], {
          $top: String(QUERY_PAGE_SIZE),
          timePrecision: "true",
        }),
        {
          body: {
            query: `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] NOT IN (${testTypes.map((type) => `'${type}'`).join(", ")}) AND [System.Id] > ${ids.at(-1) ?? 0}${since ?? ""} ORDER BY [System.Id] ASC`,
          },
        },
      ),
    )
    asOf ??= page.asOf
    const last = ids.at(-1) ?? 0
    const next = page.workItems.map((item) => item.id)
    if (next.some((id, index) => id <= (next[index - 1] ?? last)))
      throw new Error("Azure DevOps gave work items in a wrong order")
    for (const id of next) ids.push(id)
    if (next.length < QUERY_PAGE_SIZE) return { ids, asOf }
  }
}

const person = z.object({ displayName: z.string().nullish() }).nullish()
const text = z.string().nullish()

// Only the fields that the files show. Zod drops the rest, so an address of a
// person never reaches a file.
const workItemSchema = z.object({
  id: z.number().int().positive(),
  fields: z.object({
    "System.Title": z.string().default("Untitled"),
    "System.WorkItemType": z.string().default("Work item"),
    "System.TeamProject": text,
    "System.State": text,
    "System.AreaPath": text,
    "System.IterationPath": text,
    "System.Tags": text,
    "System.AssignedTo": person,
    "System.CreatedDate": text,
    "System.ChangedDate": text,
    "System.CommentCount": z.number().nullish(),
    "System.Description": text,
    "Microsoft.VSTS.Common.AcceptanceCriteria": text,
    "Microsoft.VSTS.TCM.ReproSteps": text,
  }),
  relations: z
    .array(
      z.object({
        rel: z.string(),
        url: z.string(),
        attributes: z
          .object({ name: text, resourceSize: z.number().nullish() })
          .nullish(),
      }),
    )
    .nullish(),
  /** The fields that are Markdown. A field that is not here is HTML. */
  multilineFieldsFormat: z
    .record(z.string(), z.union([z.string(), z.number()]))
    .nullish(),
})
export type AzureDevOpsWorkItem = z.infer<typeof workItemSchema>

/** The most work items of one batch read, from the documentation. */
export const WORK_ITEM_BATCH_SIZE = 200

/**
 * Up to 200 work items with their fields and links, in one request. A work
 * item that the person cannot read any more is not in the answer. When the
 * texts together are too large for one answer, two requests read one half
 * each. A null project reads the work items of the whole organization.
 */
export async function getWorkItems(
  api: AzureDevOpsApi,
  organization: string,
  projectId: string | null,
  ids: readonly number[],
): Promise<AzureDevOpsWorkItem[]> {
  try {
    const { value } = await readJson(
      z.object({ value: z.array(workItemSchema.nullable()) }),
      await request(
        api,
        orgUrl(organization, [
          ...(projectId ? [projectId] : []),
          "_apis",
          "wit",
          "workitemsbatch",
        ]),
        // `fields` cannot come with `$expand`, so all fields come.
        { body: { ids, $expand: "Relations", errorPolicy: "Omit" } },
      ),
    )
    return value.filter((item) => item !== null)
  } catch (error) {
    if (!(error instanceof ProviderAnswerTooLargeError) || ids.length < 2)
      throw error
    const half = Math.ceil(ids.length / 2)
    return [
      ...(await getWorkItems(api, organization, projectId, ids.slice(0, half))),
      ...(await getWorkItems(api, organization, projectId, ids.slice(half))),
    ]
  }
}

/**
 * True when Azure DevOps proves that each work item left the project: it is in
 * the recycle bin, or the person reads it in another project. An item that the
 * person cannot see proves nothing, because it can be a lost permission.
 */
export async function didWorkItemsLeave(
  api: AzureDevOpsApi,
  organization: string,
  project: { id: string; name: string },
  ids: readonly number[],
): Promise<boolean> {
  const list = z.array(z.object({ id: z.coerce.number() }))
  // The documentation shows an array. Other lists of this API have `value`.
  const answer = await readJson(
    z.union([list, z.object({ value: list })]),
    await request(
      api,
      orgUrl(organization, [project.id, "_apis", "wit", "recyclebin"]),
    ),
  )
  const deleted = new Set(
    (Array.isArray(answer) ? answer : answer.value).map(({ id }) => id),
  )
  const others = ids.filter((id) => !deleted.has(id))
  for (let start = 0; start < others.length; start += WORK_ITEM_BATCH_SIZE) {
    const batch = others.slice(start, start + WORK_ITEM_BATCH_SIZE)
    const moved = (await getWorkItems(api, organization, null, batch)).filter(
      ({ fields }) =>
        fields["System.TeamProject"] &&
        fields["System.TeamProject"] !== project.name,
    )
    if (moved.length < batch.length) return false
  }
  return true
}

const commentSchema = z.object({
  id: z.number(),
  text: z.string().default(""),
  format: z.string().nullish(),
  createdBy: person,
  createdDate: text,
  isDeleted: z.boolean().nullish(),
})
export type AzureDevOpsComment = z.infer<typeof commentSchema>

/**
 * The comments of one work item, from the oldest. The API has no request for
 * the comments of more than one work item.
 */
export async function listWorkItemComments(
  api: AzureDevOpsApi,
  organization: string,
  projectId: string,
  id: number,
): Promise<AzureDevOpsComment[]> {
  const comments: AzureDevOpsComment[] = []
  const tokens = new Set<string>()
  let continuationToken: string | null | undefined
  do {
    const page = await readJson(
      z.object({
        comments: z.array(commentSchema),
        continuationToken: z.string().nullish(),
      }),
      await request(
        api,
        orgUrl(
          organization,
          [projectId, "_apis", "wit", "workItems", String(id), "comments"],
          {
            "api-version": "7.1-preview.4",
            $top: "200",
            order: "asc",
            ...(continuationToken ? { continuationToken } : {}),
          },
        ),
      ),
    )
    comments.push(...page.comments)
    continuationToken = page.continuationToken
    checkNextPage(tokens, continuationToken)
  } while (continuationToken)
  return comments.filter((comment) => !comment.isDeleted)
}

/** A list must fail when it starts again or has no end. */
function checkNextPage(seen: Set<string>, token: string | null | undefined) {
  if (!token) return
  if (seen.size >= 1_000)
    throw new Error("Azure DevOps gave more than 1,000 pages of a list")
  if (seen.has(token)) throw new Error("Azure DevOps repeated a page of a list")
  seen.add(token)
}

/**
 * The bytes of an attachment of a work item. The documented answer is a 200
 * with the bytes. A redirect to the storage gets a request with no token
 * (https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/attachments/get?view=azure-devops-rest-7.1).
 */
export async function downloadWorkItemAttachment(
  api: AzureDevOpsApi,
  organization: string,
  projectId: string,
  attachmentId: string,
  limits: { maxBytes: number; deadlineAt: number },
): Promise<Buffer> {
  const response = await request(
    api,
    orgUrl(organization, [
      projectId,
      "_apis",
      "wit",
      "attachments",
      attachmentId,
    ]),
    { deadlineAt: limits.deadlineAt },
  )
  const url = storageUrlOf(response)
  if (!url) return readBoundedBytes(response, limits.maxBytes)
  void response.body?.cancel().catch(() => {})
  const file = await downloadConnectorAsset({
    url,
    budget: createConnectorAssetBudget({
      maxAssetBytes: limits.maxBytes,
      maxDurationMs: limits.deadlineAt - Date.now(),
    }),
  })
  if (file.status === "downloaded") return file.bytes
  if (file.reason === "asset_limit")
    throw new ProviderAnswerTooLargeError(limits.maxBytes)
  throw new Error("The download from the Azure storage failed")
}

const wikiSchema = z.object({
  id: z.guid().toLowerCase(),
  name: z.string(),
  isDisabled: z.boolean().nullish(),
  /** A wiki of a Git repository has its branches here. The first is shown. */
  versions: z.array(z.object({ version: z.string() })).nullish(),
})
export type AzureDevOpsWiki = z.infer<typeof wikiSchema>

export async function listWikis(
  api: AzureDevOpsApi,
  organization: string,
  projectId: string,
): Promise<AzureDevOpsWiki[]> {
  const { value } = await readJson(
    z.object({ value: z.array(wikiSchema) }),
    await request(
      api,
      orgUrl(organization, [projectId, "_apis", "wiki", "wikis"]),
    ),
  )
  return value.filter((wiki) => !wiki.isDisabled)
}

const versionQuery = (wiki: AzureDevOpsWiki): Record<string, string> => {
  const version = wiki.versions?.[0]?.version
  return version
    ? {
        "versionDescriptor.version": version,
        "versionDescriptor.versionType": "branch",
      }
    : {}
}

const wikiPageSchema = z.object({
  id: z.number().int().positive(),
  /** The titles from the top, for example `/Handbook/On call`. */
  path: z.string(),
})
export type AzureDevOpsWikiPage = z.infer<typeof wikiPageSchema>

/** All pages of a wiki. The list has no text and no time of a change. */
export async function listWikiPages(
  api: AzureDevOpsApi,
  organization: string,
  projectId: string,
  wiki: AzureDevOpsWiki,
): Promise<AzureDevOpsWikiPage[]> {
  const pages: AzureDevOpsWikiPage[] = []
  const tokens = new Set<string>()
  let continuationToken: string | null = null
  do {
    const response: Response = await request(
      api,
      orgUrl(
        organization,
        [projectId, "_apis", "wiki", "wikis", wiki.id, "pagesbatch"],
        versionQuery(wiki),
      ),
      {
        body: { top: 100, ...(continuationToken ? { continuationToken } : {}) },
      },
    )
    continuationToken = response.headers.get("x-ms-continuationtoken")
    pages.push(
      ...(
        await readJson(z.object({ value: z.array(wikiPageSchema) }), response)
      ).value,
    )
    checkNextPage(tokens, continuationToken)
  } while (continuationToken)
  return pages
}

/** The Markdown of a page, or null when the page went away after the list. */
export async function getWikiPageText(
  api: AzureDevOpsApi,
  organization: string,
  projectId: string,
  wiki: AzureDevOpsWiki,
  path: string,
): Promise<string | null> {
  try {
    const { content } = await readJson(
      z.object({ content: z.string().default("") }),
      await request(
        api,
        orgUrl(
          organization,
          [projectId, "_apis", "wiki", "wikis", wiki.id, "pages"],
          { path, includeContent: "true", ...versionQuery(wiki) },
        ),
      ),
    )
    return content
  } catch (error) {
    if (error instanceof AzureDevOpsApiError && error.status === 404)
      return null
    throw error
  }
}
