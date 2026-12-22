import { ClickHouseError } from "@clickhouse/client"
import { asc, eq } from "drizzle-orm"

import { withOrgDbContext } from "../../db/client.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { connectorMirrorRoot } from "../../domain/codeIngestion/connectorMirrorPaths.js"
import { servingIdForKnowledgePath } from "../../domain/workspaces/hydrate.js"
import { knowledgeStore } from "../../knowledge-reader/plane-reader.js"
import type { KnowledgeReadScope } from "../../knowledge-store/knowledge-store.js"
import { readyKnowledgeHeads } from "../../models/knowledge-state.js"
import { getLogger } from "../../observability/logger.js"
import { GITHUB_ISSUES_PREFIX } from "../../services/github/issue-mirror/converter.js"
import { GITHUB_PR_PULLS_PREFIX } from "../../services/github/pull-request-mirror/converter.js"
import type { CallOrg } from "./tool-org.js"

const SLACK_CHANNELS = "slack/channels/"
/** One value: the two GitHub kinds count their repositories together. */
const REPOSITORIES = ["repository", "repositories"] as const

/** The folders of a path that tell the content and its scope; else 1. */
const FOLDER_DEPTHS = {
  github: 4,
  linear: 4,
  slack: 4,
  buildkite: 4,
  confluence: 2,
  plain: 2,
  chat: 2,
}

/**
 * What the files under a folder of a Workspace repository are, in the order
 * of the texts. The rest of a folder path is the scope: `names` shows it by
 * name (with that word before the names), and `count` shows only how many.
 * `folder` is the folder of the content below the scope: the other files
 * there (a pipeline, a team, a channel) are not the content that we name.
 *
 * The entries with no prefix are for the files of each other folder, for
 * example of a team that syncs a tool with its own job: `kinds` has the
 * document kinds that have the word `content`, and the scope is the folder.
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
  { prefix: "chat/", product: "chat", content: "threads", names: "" },
  {
    prefix: "",
    product: "other",
    content: "issues",
    kinds: ["Issue", "Ticket"],
    names: "",
  },
  {
    prefix: "",
    product: "other",
    content: "pull requests",
    kinds: ["PullRequest"],
    names: "",
  },
  { prefix: "", product: "other", content: "files", names: "" },
] as const satisfies ReadonlyArray<{
  prefix: string
  product: string
  content: string
  folder?: string
  names?: string
  kinds?: readonly string[]
  count?: readonly [one: string, many: string]
}>

/** Content that search can return, of one scope. */
export type SearchableSource = {
  kind: (typeof SOURCE_KINDS)[number]
  /** The team key, channel name, repository, …; as the folder gives it. */
  scope: string
}

export type OrgSources = {
  slug: string
  workspaces: Array<{ slug: string; sources: SearchableSource[] }>
  /** False when the knowledge store did not answer: `sources` is empty. */
  known: boolean
}

/** What the files of `folder` with the document kind `kind` are, or null. */
function sourceOfFolder(folder: string, kind: string): SearchableSource | null {
  // The source files (ADR-050) are settings, and a dot folder is for tools.
  if (kind === "Source" || folder.startsWith(".")) return null
  const connector = connectorMirrorRoot(folder) !== null
  for (const entry of SOURCE_KINDS) {
    // Another file of a connector, for example a team or a cycle.
    if (entry.prefix === "" && connector) return null
    if (!folder.startsWith(entry.prefix)) continue
    if ("kinds" in entry && !entry.kinds.some((item) => item === kind)) continue
    const below = "folder" in entry ? entry.folder : ""
    const rest = folder.slice(entry.prefix.length)
    if (!rest.endsWith(below)) continue
    return {
      kind: entry,
      scope: rest.slice(0, rest.length - below.length).replace(/\/$/, ""),
    }
  }
  return null
}

/**
 * The Workspaces of one org, each with the content that a search can return
 * now. It comes only from the files that the knowledge store serves, the
 * same that a search reads. Thus a source in its first import is not in the
 * result, and content that a team syncs with its own job is. One query for
 * each table, for all Workspaces of the org.
 */
export async function loadOrgSources(org: CallOrg): Promise<OrgSources> {
  const rows = await withOrgDbContext(org.id, (db) =>
    db
      .select({ id: workspaces.id, slug: workspaces.slug })
      .from(workspaces)
      .where(eq(workspaces.orgId, org.id))
      .orderBy(asc(workspaces.slug)),
  )
  const heads = await readyKnowledgeHeads(
    org.id,
    rows.map((row) => row.id),
  )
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
      const folders = await knowledgeStore().listContentFolders(
        scope,
        FOLDER_DEPTHS,
        signal,
      )
      const channels = await slackChannelNames(scope, folders, signal)
      for (const { workspaceId, folder, kind } of folders) {
        const source = sourceOfFolder(folder, kind)
        if (!source) continue
        const list = found.get(workspaceId) ?? []
        list.push(
          source.kind.prefix === SLACK_CHANNELS
            ? { ...source, scope: channels.get(folder) ?? "" }
            : source,
        )
        found.set(workspaceId, list)
      }
    } catch (error) {
      known = false
      // The type only: the message can quote a parameter, a path here.
      getLogger().warn("Could not read the content folders", {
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
 * (`#eng`) of the index file of the channel: the folder can have only the id.
 */
async function slackChannelNames(
  scope: KnowledgeReadScope,
  folders: ReadonlyArray<{ workspaceId: string; folder: string }>,
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const refs = folders.flatMap(({ workspaceId, folder }) =>
    folder.startsWith(SLACK_CHANNELS) && folder.endsWith("/threads/")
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
