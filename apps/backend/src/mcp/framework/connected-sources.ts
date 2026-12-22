import { asc, eq } from "drizzle-orm"

import { withOrgDbContext } from "../../db/client.js"
import { workspaceSources } from "../../db/schema/workspace_sources.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { SOURCE_ADAPTERS } from "../../domain/workspace-sources/adapter.js"
import { githubSourceScopeRepositories } from "../../domain/workspace-sources/providers/github.js"
import {
  SOURCE_SCOPES,
  sourceProviderSchema,
} from "../../domain/workspace-sources/sources-file.js"
import { servingIdForKnowledgePath } from "../../domain/workspaces/hydrate.js"
import { beforeDeadline } from "../../knowledge-reader/orchestrator.js"
import { knowledgeStore } from "../../knowledge-reader/plane-reader.js"
import { readyKnowledgeHeads } from "../../models/knowledge-state.js"
import { listOrgConnections } from "../../models/org-connections.js"
import { getLogger } from "../../observability/logger.js"
import { GITHUB_ISSUES_PREFIX } from "../../services/github/issue-mirror/converter.js"
import { GITHUB_PR_PULLS_PREFIX } from "../../services/github/pull-request-mirror/converter.js"
import type { CallOrg } from "./tool-org.js"

const SLACK_CHANNELS = "slack/channels/"

/**
 * What the files under a folder of a Workspace repository are, in the order
 * of the texts. The rest of a folder path is the scope: `names` shows it by
 * name (with that word before the names), and `count` shows only how many.
 */
export const SOURCE_KINDS = [
  {
    prefix: "linear/teams/",
    product: "Linear",
    content: "issues",
    names: "teams ",
  },
  {
    prefix: "linear/projects/",
    product: "Linear",
    content: "issues",
    count: ["project", "projects"],
  },
  {
    prefix: GITHUB_PR_PULLS_PREFIX,
    product: "GitHub",
    content: "pull requests",
    count: ["repository", "repositories"],
  },
  {
    prefix: GITHUB_ISSUES_PREFIX,
    product: "GitHub",
    content: "issues",
    count: ["repository", "repositories"],
  },
  { prefix: SLACK_CHANNELS, product: "Slack", content: "threads", names: "" },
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

/** The folders of a Workspace repository that one source writes. */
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
  return scope.success
    ? (SOURCE_ADAPTERS[provider]?.managedPaths(scope.data) ?? [])
    : []
}

/**
 * The Workspaces of one org, each with the sources that a search can return
 * now. A source counts when its row is `ok`, its connection works, and the
 * knowledge store holds a file under its folder. Thus a source in its first
 * import, or a broken one, is not in the result. One query for each table,
 * for all Workspaces of the org.
 */
export async function loadOrgSources(org: CallOrg): Promise<OrgSources> {
  const { rows, sources } = await withOrgDbContext(org.id, async (db) => ({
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
  }))
  const [connections, heads] = await Promise.all([
    listOrgConnections(org.id),
    readyKnowledgeHeads(
      org.id,
      rows.map((row) => row.id),
    ),
  ])
  const working = new Set(
    connections.flatMap(({ id, status }) =>
      status === "connected" ? [id] : [],
    ),
  )
  const folders = new Map(
    [...heads.keys()].map((id) => [id, new Set(["knowledge/"])]),
  )
  for (const source of sources) {
    if (source.status !== "ok") continue
    if (source.connectionId && !working.has(source.connectionId)) continue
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
    try {
      // A client waits for this text when it connects.
      await beforeDeadline(performance.now() + 2_000, async () => {
        const held = (
          await knowledgeStore().listFoldersWithFiles(scope, [
            ...new Set([...folders.values()].flatMap((set) => [...set])),
          ])
        ).filter(({ workspaceId, folder }) =>
          folders.get(workspaceId)?.has(folder),
        )
        const channels = await slackChannelNames(scope, held)
        for (const { workspaceId, folder } of held) {
          const kind = SOURCE_KINDS.find(({ prefix }) =>
            folder.startsWith(prefix),
          )
          if (!kind) continue
          const scopeName =
            kind.prefix === SLACK_CHANNELS
              ? (channels.get(folder) ?? "")
              : folder.slice(kind.prefix.length, -1)
          const list = found.get(workspaceId) ?? []
          list.push({ kind, scope: scopeName })
          found.set(workspaceId, list)
        }
      })
    } catch (error) {
      known = false
      getLogger().error(
        error instanceof Error ? error : new Error(String(error)),
        { step: "mcp.connected_sources" },
      )
    }
  }
  return {
    slug: org.slug,
    workspaces: rows.map(({ id, slug }) => ({
      slug,
      sources: known ? (found.get(id) ?? []) : [],
    })),
    known,
  }
}

/**
 * The name of each Slack channel folder, from the title (`#eng`) of its
 * index file: a Slack source holds only channel ids.
 */
async function slackChannelNames(
  scope: Parameters<ReturnType<typeof knowledgeStore>["readDocuments"]>[0],
  held: ReadonlyArray<{ workspaceId: string; folder: string }>,
): Promise<Map<string, string>> {
  const refs = held.flatMap(({ workspaceId, folder }) =>
    folder.startsWith(SLACK_CHANNELS)
      ? [
          {
            workspaceId,
            docKey: servingIdForKnowledgePath(workspaceId, `${folder}index.md`),
          },
        ]
      : [],
  )
  if (refs.length === 0) return new Map()
  const documents = await knowledgeStore().readDocuments(scope, refs)
  return new Map(
    documents.map(({ document }) => [
      document.path.slice(0, -"index.md".length),
      document.title,
    ]),
  )
}
