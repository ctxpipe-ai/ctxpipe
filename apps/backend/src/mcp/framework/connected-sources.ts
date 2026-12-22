import { ClickHouseError } from "@clickhouse/client"
import { asc, eq } from "drizzle-orm"

import { withOrgDbContext } from "../../db/client.js"
import { connections } from "../../db/schema/connections.js"
import { workspaceSources } from "../../db/schema/workspace_sources.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { SOURCE_ADAPTERS } from "../../domain/workspace-sources/adapter.js"
import { confluenceSourceScopeSchema } from "../../domain/workspace-sources/providers/confluence.js"
import { githubSourceScopeRepositories } from "../../domain/workspace-sources/providers/github.js"
import {
  SOURCE_SCOPES,
  sourceProviderSchema,
} from "../../domain/workspace-sources/sources-file.js"
import { servingIdForKnowledgePath } from "../../domain/workspaces/hydrate.js"
import { knowledgeStore } from "../../knowledge-reader/plane-reader.js"
import type { KnowledgeReadScope } from "../../knowledge-store/knowledge-store.js"
import { parseForgeConnectionConfig } from "../../lib/connection-config.js"
import { storedConnectionStatus } from "../../models/connection-status.js"
import { readyKnowledgeHeads } from "../../models/knowledge-state.js"
import { getLogger } from "../../observability/logger.js"
import { blockingFailures } from "../../services/confluence/workspace-source-adapter.js"
import { GITHUB_ISSUES_PREFIX } from "../../services/github/issue-mirror/converter.js"
import { GITHUB_PR_PULLS_PREFIX } from "../../services/github/pull-request-mirror/converter.js"
import type { CallOrg } from "./tool-org.js"

const SLACK_CHANNELS = "slack/channels/"
/** One value: the two GitHub kinds count their repositories together. */
const REPOSITORIES = ["repository", "repositories"] as const

/**
 * What the files under a folder of a Workspace repository are, in the order
 * of the texts. The rest of a folder path is the scope: `names` shows it by
 * name (with that word before the names), and `count` shows only how many.
 * `folder` is the folder of the content below the scope: the other files
 * there (a pipeline, a team, a channel) are not the content that we name.
 */
export const SOURCE_KINDS = [
  {
    prefix: "linear/teams/",
    product: "Linear",
    content: "issues",
    folder: "issues/",
    names: "teams ",
  },
  {
    prefix: "linear/projects/",
    product: "Linear",
    content: "issues",
    folder: "issues/",
    count: ["project", "projects"],
  },
  {
    prefix: GITHUB_PR_PULLS_PREFIX,
    product: "GitHub",
    content: "pull requests",
    count: REPOSITORIES,
  },
  {
    prefix: GITHUB_ISSUES_PREFIX,
    product: "GitHub",
    content: "issues",
    count: REPOSITORIES,
  },
  {
    prefix: SLACK_CHANNELS,
    product: "Slack",
    content: "threads",
    folder: "threads/",
    names: "",
  },
  { prefix: "notion/", product: "Notion", content: "docs" },
  {
    prefix: "confluence/",
    product: "Confluence",
    content: "pages",
    names: "spaces ",
  },
  { prefix: "pagerduty/", product: "PagerDuty", content: "incidents" },
  {
    prefix: "buildkite/pipelines/",
    product: "Buildkite",
    content: "builds",
    folder: "builds/",
    names: "pipelines ",
  },
  { prefix: "plain/threads/", product: "Plain", content: "support threads" },
  { prefix: "plain/help-centers/", product: "Plain", content: "help articles" },
  // The files that ctxpipe extracts from code, and that people write.
  { prefix: "knowledge/", product: "knowledge", content: "files" },
] as const satisfies ReadonlyArray<{
  prefix: string
  product: string
  content: string
  folder?: string
  names?: string
  count?: readonly [one: string, many: string]
}>

/** One folder that search can return files of. */
export type SearchableSource = {
  kind: (typeof SOURCE_KINDS)[number]
  /** The team key, channel name, repository, …; as the provider gives it. */
  scope: string
}

export type OrgSources = {
  slug: string
  workspaces: Array<{ slug: string; sources: SearchableSource[] }>
  /** False when the knowledge store did not answer: `sources` is empty. */
  known: boolean
}

/** The folders of a Workspace repository that hold the content of a source. */
function sourceFolders(row: {
  provider: string | null
  scope: Record<string, unknown>
}): string[] {
  const provider = sourceProviderSchema.safeParse(row.provider).data
  if (!provider) return []
  // ctxpipe mirrors the pull requests and issues of a linked repository.
  if (provider === "github")
    return githubSourceScopeRepositories(row.scope).flatMap(({ name }) =>
      [GITHUB_PR_PULLS_PREFIX, GITHUB_ISSUES_PREFIX].map(
        (prefix) => `${prefix}${name.toLowerCase()}/`,
      ),
    )
  const scope = SOURCE_SCOPES[provider].schema.safeParse(row.scope)
  if (!scope.success) return []
  return (SOURCE_ADAPTERS[provider]?.managedPaths(scope.data) ?? []).map(
    (path) => `${path}${contentFolder(kindOf(path))}`,
  )
}

const kindOf = (path: string) =>
  SOURCE_KINDS.find(({ prefix }) => path.startsWith(prefix))

const contentFolder = (kind: SearchableSource["kind"] | undefined) =>
  kind && "folder" in kind ? kind.folder : ""

/** True when the connection works and no sync problem blocks the source. */
function sourceWorks(
  source: { connectionId: string | null; scope: Record<string, unknown> },
  stored: ReadonlyMap<
    string,
    Pick<typeof connections.$inferSelect, "type" | "config">
  >,
): boolean {
  // A plain git source has no connection.
  if (!source.connectionId) return true
  const connection = stored.get(source.connectionId)
  if (!connection) return false
  if (
    storedConnectionStatus(connection.type, connection.config) !== "connected"
  )
    return false
  if (connection.type !== "forge") return true
  // Only Confluence records a problem of one source on its connection.
  const scope = confluenceSourceScopeSchema.safeParse(source.scope)
  const { sourceSync } = parseForgeConnectionConfig(connection.config)
  return (
    scope.success &&
    (!sourceSync || blockingFailures(sourceSync, scope.data).length === 0)
  )
}

/**
 * The Workspaces of one org, each with the sources that a search can return
 * now. A source counts when its row is `ok`, its connection works, and the
 * knowledge store holds a file of its content. Thus a source in its first
 * import, or a broken one, is not in the result. One query for each table,
 * for all Workspaces of the org.
 */
export async function loadOrgSources(org: CallOrg): Promise<OrgSources> {
  const { rows, sources, stored } = await withOrgDbContext(
    org.id,
    async (db) => ({
      rows: await db
        .select({ id: workspaces.id, slug: workspaces.slug })
        .from(workspaces)
        .where(eq(workspaces.orgId, org.id))
        .orderBy(asc(workspaces.slug)),
      sources: await db
        .select({
          workspaceId: workspaceSources.workspaceId,
          connectionId: workspaceSources.connectionId,
          provider: workspaceSources.provider,
          scope: workspaceSources.scope,
          status: workspaceSources.status,
        })
        .from(workspaceSources)
        .where(eq(workspaceSources.orgId, org.id)),
      stored: await db
        .select({
          id: connections.id,
          type: connections.type,
          config: connections.config,
        })
        .from(connections)
        .where(eq(connections.orgId, org.id)),
    }),
  )
  const heads = await readyKnowledgeHeads(
    org.id,
    rows.map((row) => row.id),
  )
  const byId = new Map(stored.map((connection) => [connection.id, connection]))
  const folders = new Map(
    [...heads.keys()].map((id) => [id, new Set(["knowledge/"])]),
  )
  for (const source of sources) {
    if (source.status !== "ok" || !sourceWorks(source, byId)) continue
    for (const folder of sourceFolders(source))
      folders.get(source.workspaceId)?.add(folder)
  }

  const found = new Map<string, SearchableSource[]>()
  let known = true
  if (heads.size > 0) {
    const scope = {
      orgId: org.id,
      heads: [...heads].map(([workspaceId, head]) => ({
        workspaceId,
        ...head,
      })),
    }
    // A client waits for this text when it connects.
    const signal = AbortSignal.timeout(2_000)
    try {
      const held = (
        await knowledgeStore().listFoldersWithFiles(
          scope,
          [...new Set([...folders.values()].flatMap((set) => [...set]))],
          signal,
        )
      ).filter(({ workspaceId, folder }) =>
        folders.get(workspaceId)?.has(folder),
      )
      const channels = await slackChannelNames(scope, held, signal)
      for (const { workspaceId, folder } of held) {
        const kind = kindOf(folder)
        if (!kind) continue
        const end = -1 - contentFolder(kind).length
        const list = found.get(workspaceId) ?? []
        list.push({
          kind,
          scope:
            kind.prefix === SLACK_CHANNELS
              ? (channels.get(folder) ?? "")
              : folder.slice(kind.prefix.length, end),
        })
        found.set(workspaceId, list)
      }
    } catch (error) {
      known = false
      // The type only: the message can quote a parameter, a path here.
      getLogger().warn("Could not read which sources hold files", {
        step: "mcp.connected_sources",
        errorType:
          error instanceof ClickHouseError
            ? error.code
            : error instanceof Error
              ? error.name
              : "unknown",
      })
    }
  }
  return {
    slug: org.slug,
    workspaces: rows.map(({ id, slug }) => ({
      slug,
      sources: found.get(id) ?? [],
    })),
    known,
  }
}

/**
 * The name of the channel of each Slack threads folder, from the title
 * (`#eng`) of the index file of the channel: a Slack source holds only ids.
 */
async function slackChannelNames(
  scope: KnowledgeReadScope,
  held: ReadonlyArray<{ workspaceId: string; folder: string }>,
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const refs = held.flatMap(({ workspaceId, folder }) =>
    folder.startsWith(SLACK_CHANNELS)
      ? [
          {
            workspaceId,
            docKey: servingIdForKnowledgePath(
              workspaceId,
              folder.replace(/threads\/$/, "index.md"),
            ),
          },
        ]
      : [],
  )
  if (refs.length === 0) return new Map()
  const documents = await knowledgeStore().readDocuments(scope, refs, signal)
  return new Map(
    documents.map(({ document }) => [
      document.path.replace(/index\.md$/, "threads/"),
      document.title,
    ]),
  )
}
