import { z } from "zod"

import { assertNotInOrgDbContext } from "../../db/client.js"
import { gitlabRequest, readGitlabJson } from "./client.js"
import type { GitlabIssue, GitlabMergeRequest } from "./converter.js"

/** The most merge requests, issues or epics of one project or group. */
export const GITLAB_MIRROR_MAX_ITEMS = 200

const time = z.string().refine((value) => !Number.isNaN(Date.parse(value)), {
  message: "Use an ISO 8601 time",
})
const person = z
  .object({ name: z.string() })
  .nullish()
  .transform((value) => value?.name ?? null)
const nodes = <T extends z.ZodTypeAny>(node: T) =>
  z
    .object({ nodes: z.array(node.nullable()).nullable() })
    .nullish()
    .transform((value) => (value?.nodes ?? []).filter((item) => item !== null))
const labels = nodes(z.object({ title: z.string() })).transform((values) =>
  values.map(({ title }) => title),
)

const notes = z
  .object({
    nodes: z.array(
      z.object({
        body: z.string(),
        internal: z.boolean().nullable(),
        system: z.boolean(),
        createdAt: time,
        author: person,
      }),
    ),
    pageInfo: z.object({ hasPreviousPage: z.boolean() }),
  })
  .transform((value) => ({
    // An internal note is only for the members of the project.
    comments: value.nodes
      .filter((note) => note.internal === false && !note.system)
      .map(({ author, createdAt, body }) => ({ author, createdAt, body })),
    moreComments: value.pageInfo.hasPreviousPage,
  }))

const NOTES = `notes(filter: ONLY_COMMENTS, last: 50) {
  nodes { body internal system createdAt author { name } }
  pageInfo { hasPreviousPage }
}`

const ITEM_FIELDS =
  "iid title description webUrl createdAt updatedAt author { name }"
const itemFields = {
  // The iid is the file name.
  iid: z.string().regex(/^\d+$/),
  title: z.string(),
  description: z.string().nullable(),
  webUrl: z.string(),
  createdAt: time,
  updatedAt: time,
  author: person,
}

const connection = <T extends z.ZodTypeAny>(node: T) =>
  z
    .object({
      nodes: z.array(node),
      pageInfo: z.object({
        hasNextPage: z.boolean(),
        endCursor: z.string().nullable(),
      }),
    })
    .nullish()

const mergeRequestNode = z
  .object({
    ...itemFields,
    state: z.string(),
    mergedAt: time.nullable(),
    mergeUser: person,
    sourceBranch: z.string(),
    targetBranch: z.string(),
    labels,
    approvedBy: nodes(z.object({ name: z.string() })),
    diffStats: z.array(z.object({ path: z.string() })).nullable(),
    notes,
  })
  .transform(
    ({ webUrl, mergeUser, approvedBy, diffStats, notes, ...item }) => ({
      ...item,
      url: webUrl,
      mergedBy: mergeUser,
      approvedBy: approvedBy.map(({ name }) => name),
      files: (diffStats ?? []).map(({ path }) => path),
      ...notes,
    }),
  )

const issueNode = z
  .object({
    ...itemFields,
    state: z.string(),
    confidential: z.boolean(),
    closedAt: time.nullable(),
    labels,
    notes,
  })
  .transform(({ webUrl, notes, ...item }) => ({
    ...item,
    url: webUrl,
    ...notes,
  }))

const epicNode = z
  .object({
    ...itemFields,
    webUrl: z.string().nullable(),
    state: z.string(),
    confidential: z.boolean(),
    closedAt: time.nullable(),
    features: z.object({
      labels: z.object({ labels }).nullish(),
      notes: z.object({ notes }).nullish(),
    }),
  })
  .transform(({ webUrl, features, ...item }) => ({
    ...item,
    url: webUrl ?? "",
    labels: features.labels?.labels ?? [],
    comments: features.notes?.notes.comments ?? [],
    moreComments: features.notes?.notes.moreComments ?? false,
  }))

/**
 * One GraphQL query. Its answer is the page of one kind of item with all
 * that a file shows, so a page is one request. GitLab counts the complexity
 * of a query (at most 250 with a token); each query here is below 100.
 */
async function gitlabQuery<T>(
  accessToken: string,
  query: string,
  variables: Record<string, unknown>,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
): Promise<T> {
  assertNotInOrgDbContext()
  const response = await gitlabRequest(accessToken, "/api/graphql", {
    query,
    variables,
  })
  // A page of merge requests with their comments is far below 32 MiB.
  const body = await readGitlabJson(
    response,
    z.object({
      data: z.unknown(),
      errors: z.array(z.object({ message: z.string() })).optional(),
    }),
    "query",
    32 * 1024 * 1024,
  )
  if (body.errors?.length)
    throw new Error(
      `GitLab query failed: ${body.errors
        .map(({ message }) => message)
        .join("; ")
        .slice(0, 500)}`,
    )
  return schema.parse(body.data)
}

type Page<T> = {
  nodes: T[]
  pageInfo: { hasNextPage: boolean; endCursor: string | null }
}

/** The newest items, page by page, or the reason why there is no first page. */
async function readPages<T, R extends string>(
  readPage: (after: string | null) => Promise<Page<T> | R>,
): Promise<T[] | R> {
  const items: T[] = []
  let after: string | null = null
  do {
    const page: Page<T> | R = await readPage(after)
    if (typeof page === "string") return page
    items.push(...page.nodes)
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
  } while (after !== null && items.length < GITLAB_MIRROR_MAX_ITEMS)
  return items.slice(0, GITLAB_MIRROR_MAX_ITEMS)
}

const EMPTY = {
  nodes: [],
  pageInfo: { hasNextPage: false, endCursor: null },
}

type ReadInput = {
  accessToken: string
  /** Read only these items, not the newest ones. */
  iids?: string[] | undefined
}

/**
 * The merged merge requests of a project that changed last, or `not_found`
 * when the token cannot read them. A project with merge requests turned off
 * has none.
 */
export function listGitlabMergeRequests(
  input: ReadInput & { project: string },
): Promise<GitlabMergeRequest[] | "not_found"> {
  return readPages(async (after) => {
    const { project } = await gitlabQuery(
      input.accessToken,
      `query($path: ID!, $iids: [String!], $after: String) {
        project(fullPath: $path) {
          mergeRequestsEnabled
          userPermissions { readMergeRequest }
          mergeRequests(state: merged, sort: UPDATED_DESC, iids: $iids, first: 25, after: $after) {
            nodes {
              ${ITEM_FIELDS} state mergedAt mergeUser { name } sourceBranch targetBranch
              labels(first: 50) { nodes { title } }
              approvedBy(first: 50) { nodes { name } }
              diffStats { path }
              ${NOTES}
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }`,
      { path: input.project, iids: input.iids ?? null, after },
      z.object({
        project: z
          .object({
            mergeRequestsEnabled: z.boolean().nullable(),
            userPermissions: z.object({ readMergeRequest: z.boolean() }),
            mergeRequests: connection(mergeRequestNode),
          })
          .nullable(),
      }),
    )
    if (project?.mergeRequestsEnabled === false) return EMPTY
    if (!project?.mergeRequests || !project.userPermissions.readMergeRequest)
      return "not_found"
    return project.mergeRequests
  })
}

/**
 * The issues of a project that changed last, without the confidential ones,
 * or `not_found`. A project with issues turned off has none.
 */
export async function listGitlabIssues(
  input: ReadInput & { project: string },
): Promise<GitlabIssue[] | "not_found"> {
  const issues = await readPages(async (after) => {
    const { project } = await gitlabQuery(
      input.accessToken,
      `query($path: ID!, $iids: [String!], $after: String) {
        project(fullPath: $path) {
          issuesEnabled
          issues(confidential: false, sort: UPDATED_DESC, iids: $iids, first: 50, after: $after) {
            nodes {
              ${ITEM_FIELDS} state confidential closedAt
              labels(first: 50) { nodes { title } }
              ${NOTES}
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }`,
      { path: input.project, iids: input.iids ?? null, after },
      z.object({
        project: z
          .object({
            issuesEnabled: z.boolean().nullable(),
            issues: connection(issueNode),
          })
          .nullable(),
      }),
    )
    if (project?.issuesEnabled === false) return EMPTY
    return project?.issues ?? "not_found"
  })
  return withoutConfidential(issues)
}

/**
 * The epics of a group that changed last, without the confidential ones and
 * without those of its subgroups, or `not_found`. A group whose plan has no
 * epics gives none.
 */
export async function listGitlabEpics(input: {
  accessToken: string
  group: string
}): Promise<GitlabIssue[] | "not_found"> {
  const epics = await readPages(async (after) => {
    const { group } = await gitlabQuery(
      input.accessToken,
      `query($path: ID!, $after: String) {
        group(fullPath: $path) {
          workItems(types: [EPIC], confidential: false, includeDescendants: false, sort: UPDATED_DESC, first: 20, after: $after) {
            nodes {
              ${ITEM_FIELDS} state confidential closedAt
              features {
                labels { labels(first: 50) { nodes { title } } }
                notes { ${NOTES} }
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }`,
      { path: input.group, after },
      z.object({
        group: z.object({ workItems: connection(epicNode) }).nullable(),
      }),
    )
    return group?.workItems ?? "not_found"
  })
  return withoutConfidential(epics)
}

/** The query asks for no confidential item; this check does not trust it. */
function withoutConfidential<T extends { confidential: boolean }>(
  items: T[] | "not_found",
): T[] | "not_found" {
  return items === "not_found"
    ? items
    : items.filter((item) => !item.confidential)
}

/**
 * The projects and groups of a scope that the token cannot read, in one
 * request. A project is readable when the token reads its merge requests, or
 * when they are turned off.
 */
export async function listUnreadableGitlabPaths(
  accessToken: string,
  scope: { projects?: string[] | undefined; groups?: string[] | undefined },
): Promise<string[]> {
  const projects = scope.projects ?? []
  const groups = scope.groups ?? []
  const data = await gitlabQuery(
    accessToken,
    `query($projects: [String!]${groups.map((_, index) => `, $group${index}: ID!`).join("")}) {
      projects(fullPaths: $projects, first: 50) {
        nodes { fullPath mergeRequestsEnabled userPermissions { readMergeRequest } }
      }
      ${groups.map((_, index) => `group${index}: group(fullPath: $group${index}) { fullPath }`).join("\n")}
    }`,
    {
      projects,
      ...Object.fromEntries(
        groups.map((path, index) => [`group${index}`, path]),
      ),
    },
    z
      .object({
        projects: nodes(
          z.object({
            fullPath: z.string(),
            mergeRequestsEnabled: z.boolean().nullable(),
            userPermissions: z.object({ readMergeRequest: z.boolean() }),
          }),
        ),
      })
      .catchall(z.unknown()),
  )
  const readable = new Set(
    data.projects
      .filter(
        (project) =>
          project.mergeRequestsEnabled === false ||
          project.userPermissions.readMergeRequest,
      )
      .map((project) => project.fullPath.toLowerCase()),
  )
  return [
    ...projects.filter((path) => !readable.has(path.toLowerCase())),
    ...groups.filter((_, index) => !data[`group${index}`]),
  ]
}
