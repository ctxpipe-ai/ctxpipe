import type { Env } from "../../config/env.js"
import type {
  SourceAdapter,
  SourceFetchResult,
} from "../../domain/workspace-sources/adapter.js"
import type { JiraSourceScope } from "../../domain/workspace-sources/providers/jira.js"
import {
  SOURCE_ITEM_MAX_TRIES,
  syncSourceItems,
} from "../../domain/workspace-sources/sync-items.js"
import {
  getJiraConnection,
  type JiraConnection,
  jiraApiAccess,
  markJiraConnectionRevoked,
} from "../../models/jira-connector.js"
import { getLogger } from "../../observability/logger.js"
import {
  connectorAssetCommitFile,
  consumeConnectorAssetBytePool,
  createConnectorAssetBudget,
  createConnectorAssetBytePool,
  withoutUnchanged,
} from "../connectors/assets.js"
import type { GitFileChange } from "../git/file-change.js"
import {
  downloadJiraAttachment,
  getJiraIssues,
  getJiraProject,
  isJiraServiceProject,
  type JiraApi,
  type JiraFields,
  type JiraIssue,
  JiraUnauthorizedError,
  listJiraProjectIssues,
  readJiraFields,
  readJiraSiteUrl,
} from "./client.js"
import {
  jiraAttachmentPath,
  jiraIssueAssetPrefix,
  jiraIssueFile,
  jiraIssuePath,
  jiraProjectFile,
  jiraProjectRoot,
} from "./converter.js"
import {
  type JiraSourceEvent,
  jiraEventMatches,
  jiraProjectOfKey,
  mergeJiraSourceEvents,
  parseJiraSourceEvent,
} from "./source-event.js"

/** The text that a source of a refused Jira connection shows. */
export const JIRA_RECONNECT_DETAIL =
  "Jira does not accept the ctxpipe app of this connection any more. Install the app again from the Connectors page."

/** The API of a connection. A sync reads the hourly token again when it ends. */
export function jiraApiOf(
  connection: JiraConnection,
  env: Env,
  maxWaitMs?: number,
): { api: JiraApi; markRevoked: () => Promise<void> } | null {
  let current = connection
  let access = jiraApiAccess(connection, env)
  if (!access) return null
  return {
    api: {
      baseUrl: access.baseUrl,
      token: () => access?.token ?? "",
      reloadToken: async () => {
        const next = await getJiraConnection(connection.orgId, connection.id)
        if (!next || next.appSystemTokenEnc === current.appSystemTokenEnc)
          return false
        current = next
        access = jiraApiAccess(next, env)
        return access !== null
      },
      maxWaitMs,
    },
    markRevoked: () => markJiraConnectionRevoked(current),
  }
}

async function loadConnection(orgId: string, connectionId: string) {
  const connection = await getJiraConnection(orgId, connectionId)
  if (!connection) throw new Error("The Jira connection does not exist")
  return connection
}

/** Why a project cannot sync, or null. */
function projectProblem(
  key: string,
  project: Awaited<ReturnType<typeof getJiraProject>>,
): string | null {
  if (project === "not_found")
    return `ctxpipe cannot read the Jira project ${key}. Give the ctxpipe app access to it, or remove it from the source.`
  if (project.key !== key)
    return `The Jira project ${key} now has the key ${project.key}. Change the key in the source.`
  return isJiraServiceProject(project)
    ? `The Jira project ${key} is a service project. ctxpipe does not read service requests. Remove it from the source.`
    : null
}

/** An issue file with the list of custom fields that it shows. */
type IssueVariant = { list: string; file: GitFileChange }

/** One sync of a connection: what the reads and the files of it share. */
type JiraSync = {
  api: JiraApi
  siteUrl: string
  fields: JiraFields
  existing: ReadonlyMap<string, string | null>
  pool: ReturnType<typeof createConnectorAssetBytePool>
  /**
   * The lists of custom fields that the scopes of a project name. Each list
   * gives its own issue files, so a Workspace shows only its own fields.
   */
  fieldLists: (projectKey: string) => string[][]
  /** The issue files by list of custom fields, when a project has more. */
  variants: Map<string, GitFileChange[]>
}

const listKey = (customFields: readonly string[] | undefined) =>
  [...(customFields ?? [])].sort().join(",")

/**
 * The files of issues. An attachment never changes in Jira, so a copy in the
 * repository is not read again. An attachment over the limits of one sync
 * keeps its name in the file, and a later sync copies it.
 */
async function renderIssues(
  sync: JiraSync,
  issues: readonly JiraIssue[],
): Promise<{
  files: GitFileChange[]
  preserve: string[]
  variants: IssueVariant[]
}> {
  const files: GitFileChange[] = []
  const preserve: string[] = []
  const variants: IssueVariant[] = []
  for (const issue of issues) {
    const budget = createConnectorAssetBudget()
    const copied = new Set<string>()
    const assets: GitFileChange[] = []
    for (const attachment of issue.fields.attachment ?? []) {
      const path = jiraAttachmentPath(issue, attachment)
      if (sync.existing.get(path)) {
        copied.add(attachment.id)
        preserve.push(path)
        continue
      }
      const fits =
        sync.pool.remainingAssets > 0 &&
        (attachment.size ?? 0) <=
          Math.min(sync.pool.remainingBytes, budget.maxAssetBytes)
      const download = fits
        ? await downloadJiraAttachment({ api: sync.api, attachment, budget })
        : null
      if (
        download?.status === "downloaded" &&
        consumeConnectorAssetBytePool(sync.pool, download.bytes.byteLength)
      ) {
        copied.add(attachment.id)
        assets.push(connectorAssetCommitFile(path, download.bytes))
      } else if (sync.existing.has(path)) {
        // One Workspace has a copy, and this read failed. The copy stays, but the
        // others have none, so the shared issue file does not link to it now.
        preserve.push(path)
      }
    }
    const lists = sync.fieldLists(issue.fields.project.key)
    for (const [index, customFields] of lists.entries()) {
      const file = jiraIssueFile({
        siteUrl: sync.siteUrl,
        issue,
        fields: sync.fields,
        customFields,
        copied,
      })
      if (index === 0) files.push(file)
      if (lists.length > 1) variants.push({ list: listKey(customFields), file })
    }
    files.push(...assets)
  }
  return { files, preserve, variants }
}

/** Keep the variants of a read that is complete. */
function addVariants(sync: JiraSync, variants: readonly IssueVariant[]) {
  for (const { list, file } of variants) {
    const files = sync.variants.get(list)
    if (files) files.push(file)
    else sync.variants.set(list, [file])
  }
}

/** Give each scope the issue files with its own custom fields. */
function withVariants(
  sync: JiraSync,
  scopes: readonly JiraSourceScope[],
  result: SourceFetchResult & { files: GitFileChange[] },
  existing: ReadonlyArray<{ path: string; sha: string | null }>,
): SourceFetchResult {
  if (!sync.variants.size) return result
  const { files, ...rest } = result
  const varied = new Set(
    [...sync.variants.values()].flat().map((file) => file.path),
  )
  const shared = files.filter((file) => !varied.has(file.path))
  return {
    ...rest,
    filesByScope: scopes.map((scope) => {
      const roots = scope.projects.map(jiraProjectRoot)
      const own = (sync.variants.get(listKey(scope.customFields)) ?? []).filter(
        (file) => roots.some((root) => file.path.startsWith(root)),
      )
      return [...shared, ...withoutUnchanged(own, existing)]
    }),
  }
}

/** Read the changed issues of a webhook sync, and nothing else. */
async function syncChangedIssues(
  sync: JiraSync,
  event: JiraSourceEvent,
  projects: ReadonlySet<string>,
  customFields: readonly string[],
): Promise<{ files: GitFileChange[]; deletePaths: string[] }> {
  const files: GitFileChange[] = []
  const keep = new Set<string>()
  const keys = new Set(event.keys)
  for await (const issues of getJiraIssues({
    api: sync.api,
    issueIds: event.issueIds,
    fields: sync.fields,
    customFields,
  })) {
    const read = await renderIssues(
      sync,
      issues.filter((issue) => projects.has(issue.fields.project.key)),
    )
    files.push(...read.files)
    addVariants(sync, read.variants)
    for (const path of read.preserve) keep.add(path)
    for (const issue of issues) keys.add(issue.key)
  }
  for (const file of files) keep.add(file.path)
  // An issue that Jira does not give any more is gone, moved, or restricted.
  const owned = [...keys].map((key) => {
    const project = jiraProjectOfKey(key)
    return {
      file: jiraIssuePath(project, key),
      assets: jiraIssueAssetPrefix(project, key),
    }
  })
  const issueFiles = new Set(owned.map((item) => item.file))
  return {
    files,
    deletePaths: [...sync.existing.keys()].filter(
      (path) =>
        !keep.has(path) &&
        (issueFiles.has(path) ||
          owned.some((item) => path.startsWith(item.assets))),
    ),
  }
}

/**
 * The Jira adapter of the Workspace sources sync (ADR-083). A full sync reads
 * each selected project with its issues, 100 in one request, and writes them
 * under `jira/projects/<KEY>/`. A webhook sync reads only the changed issues.
 */
export const jiraSourceAdapter: SourceAdapter<JiraSourceScope> = {
  provider: "jira",
  managedPaths: (scope) => scope.projects.map(jiraProjectRoot),
  async fetch({
    orgId,
    connectionId,
    scopes,
    env,
    event,
    existing = [],
    countFailures,
  }) {
    const keys = [...new Set(scopes.flatMap((scope) => scope.projects))]
    const connection = await loadConnection(orgId, connectionId)
    const access = jiraApiOf(connection, env)
    // A refused connection keeps every file until a new install.
    if (!access || connection.status !== "installed")
      return { files: [], keepPaths: keys.map(jiraProjectRoot) }
    const { api, markRevoked } = access
    const customFields = [
      ...new Set(scopes.flatMap((scope) => scope.customFields ?? [])),
    ]
    let site: Pick<JiraSync, "siteUrl" | "fields">
    try {
      site = {
        siteUrl: await readJiraSiteUrl(api),
        fields: await readJiraFields(api),
      }
    } catch (error) {
      if (!(error instanceof JiraUnauthorizedError)) throw error
      await markRevoked()
      return { files: [], keepPaths: keys.map(jiraProjectRoot) }
    }
    const sync: JiraSync = {
      ...site,
      api,
      existing: new Map(existing.map((file) => [file.path, file.sha])),
      pool: createConnectorAssetBytePool(),
      fieldLists: (projectKey) => [
        ...new Map(
          scopes
            .filter((scope) => scope.projects.includes(projectKey))
            .map((scope) => [
              listKey(scope.customFields),
              [...(scope.customFields ?? [])].sort(),
            ]),
        ).values(),
      ],
      variants: new Map(),
    }
    const change = parseJiraSourceEvent(event)
    if (change) {
      const read = await syncChangedIssues(
        sync,
        change,
        new Set(keys),
        customFields,
      ).catch(async (error: unknown) => {
        if (error instanceof JiraUnauthorizedError) await markRevoked()
        throw error
      })
      return withVariants(
        sync,
        scopes,
        { ...read, files: withoutUnchanged(read.files, existing) },
        existing,
      )
    }
    const result = await syncSourceItems({
      provider: "jira",
      orgId,
      connectionId,
      items: keys.map((key) => ({
        key: `project:${key}`,
        root: jiraProjectRoot(key),
        projectKey: key,
      })),
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      read: async ({ projectKey }) => {
        const project = await getJiraProject(api, projectKey)
        const problem = projectProblem(projectKey, project)
        if (problem || project === "not_found")
          return { missing: problem ?? "" }
        const files: GitFileChange[] = []
        const preserve: string[] = []
        const variants: IssueVariant[] = []
        let textBytes = 0
        let oldestKey: string | null = null
        let cut: { after: string | null } | null = null
        pages: for await (const issues of listJiraProjectIssues({
          api,
          projectId: project.id,
          fields: sync.fields,
          customFields,
        })) {
          for (const issue of issues) {
            const read = await renderIssues(sync, [issue])
            for (const file of read.files)
              if (file.encoding !== "base64")
                textBytes += Buffer.byteLength(file.content)
            // One sync keeps 64 MiB of issue text of a project, the newest
            // issues first. The project file tells where the mirror stops.
            if (textBytes > 64 * 1024 * 1024) {
              cut = { after: oldestKey }
              getLogger().warn("jira_project_text_limit", {
                connectionId,
                projectKey,
              })
              break pages
            }
            oldestKey = issue.key
            files.push(...read.files)
            preserve.push(...read.preserve)
            variants.push(...read.variants)
          }
        }
        addVariants(sync, variants)
        files.push(jiraProjectFile(sync.siteUrl, project, cut))
        return { files, preserve }
      },
      isRevoked: (error) => error instanceof JiraUnauthorizedError,
      markRevoked,
    })
    return "files" in result
      ? withVariants(sync, scopes, result, existing)
      : result
  },
  async checkAccess({ orgId, connectionId, scope, env }) {
    const connection = await loadConnection(orgId, connectionId)
    if (connection.status === "revoked") return JIRA_RECONNECT_DETAIL
    const access = jiraApiOf(connection, env, 10_000)
    if (!access)
      return "The Jira app is not installed yet. Finish the Jira setup."
    const problems: string[] = []
    for (const key of scope.projects) {
      try {
        const problem = projectProblem(
          key,
          await getJiraProject(access.api, key),
        )
        if (problem) problems.push(problem)
      } catch (error) {
        if (error instanceof JiraUnauthorizedError) {
          await access.markRevoked()
          return JIRA_RECONNECT_DETAIL
        }
        // During an outage, a failure that the sync recorded still shows.
        const recorded = connection.sourceSync?.failures[`project:${key}`]
        if (recorded && recorded.tries >= SOURCE_ITEM_MAX_TRIES)
          problems.push(recorded.detail)
      }
    }
    return problems.length ? problems.join("; ") : null
  },
  matchesEvent: ({ event, scope }) => jiraEventMatches(event, scope),
  mergeEvents: mergeJiraSourceEvents,
  async syncStatus({ orgId, connectionId }) {
    return (await getJiraConnection(orgId, connectionId))?.status === "revoked"
      ? { status: "out_of_access" as const, detail: JIRA_RECONNECT_DETAIL }
      : null
  },
}
