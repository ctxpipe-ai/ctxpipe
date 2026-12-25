import { ClickHouseError } from "@clickhouse/client"
import { asc, eq } from "drizzle-orm"

import { withOrgDbContext } from "../../db/client.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { connectorMirrorRoot } from "../../domain/codeIngestion/connectorMirrorPaths.js"
import { servingIdForKnowledgePath } from "../../domain/workspaces/hydrate.js"
import { knowledgeStore } from "../../knowledge-reader/plane-reader.js"
import { readErrorType } from "../../knowledge-store/knowledge-store.js"
import { readyKnowledgeHeads } from "../../models/knowledge-state.js"
import { getLogger } from "../../observability/logger.js"
import { GITHUB_ISSUES_PREFIX } from "../../services/github/issue-mirror/converter.js"
import { GITHUB_PR_PULLS_PREFIX } from "../../services/github/pull-request-mirror/converter.js"
import { servedColumns, servedRevision } from "./call-workspace.js"
import type { CallOrg } from "./tool-org.js"

type ContentKind = {
  product: string
  content: string
  /** The folder of the files; the next folders, up to `depth`, are the scope. */
  prefix: string
  /** How many of the first folders of a path tell the content and its scope. */
  depth: number
  /**
   * The folder of the content below the scope. The other files there (a
   * team, a pipeline, a channel) are not this content.
   */
  folder?: string
  /** The text shows the scopes by name, after this word. */
  names?: string
  /** The text shows only how many scopes there are: one, many. */
  count?: readonly [one: string, many: string]
}

/**
 * The content of each connector, and of two folders with no connector. A new
 * connector needs an entry, or the text leaves it out. Another folder that is
 * not in this list has the product `other`.
 */
const FOLDER_KINDS: readonly ContentKind[] = [
  {
    prefix: "linear/teams/",
    product: "Linear",
    content: "issues",
    depth: 4,
    folder: "issues/",
    names: "teams ",
  },
  {
    prefix: "linear/projects/",
    product: "Linear",
    content: "issues",
    depth: 4,
    folder: "issues/",
    count: ["project", "projects"],
  },
  {
    prefix: GITHUB_PR_PULLS_PREFIX,
    product: "GitHub",
    content: "pull requests",
    depth: 4,
    count: ["repository", "repositories"],
  },
  {
    prefix: GITHUB_ISSUES_PREFIX,
    product: "GitHub",
    content: "issues",
    depth: 4,
    count: ["repository", "repositories"],
  },
  {
    prefix: "slack/channels/",
    product: "Slack",
    content: "threads",
    depth: 4,
    folder: "threads/",
    names: "",
  },
  { prefix: "notion/", product: "Notion", content: "docs", depth: 1 },
  {
    prefix: "confluence/",
    product: "Confluence",
    content: "pages",
    depth: 2,
    names: "spaces ",
  },
  {
    prefix: "pagerduty/",
    product: "PagerDuty",
    content: "incidents",
    depth: 1,
  },
  {
    prefix: "buildkite/pipelines/",
    product: "Buildkite",
    content: "builds",
    depth: 4,
    folder: "builds/",
    names: "pipelines ",
  },
  {
    prefix: "plain/threads/",
    product: "Plain",
    content: "support threads",
    depth: 2,
  },
  {
    prefix: "plain/help-centers/",
    product: "Plain",
    content: "help articles",
    depth: 2,
  },
  {
    prefix: "sentry/projects/",
    product: "Sentry",
    content: "error issues",
    depth: 4,
    folder: "issues/",
    names: "projects ",
  },
  // The files that ctxpipe extracts from code, and that people write.
  { prefix: "knowledge/", product: "knowledge", content: "files", depth: 1 },
  {
    prefix: "chat/",
    product: "chat",
    content: "threads",
    depth: 2,
    names: "",
  },
]

/** The word of the text for a document kind. Each other kind is `files`. */
const KIND_WORDS = {
  Issue: "issues",
  Ticket: "issues",
  PullRequest: "pull requests",
  Thread: "threads",
  Decision: "decisions",
  Incident: "incidents",
  Page: "docs",
  Article: "docs",
  Document: "docs",
  // A source file (ADR-050) is a setting, and the text does not name it.
  Source: "source",
}

/** The content that the texts can name, in their order. */
export const CONTENT_KINDS: readonly ContentKind[] = [
  ...FOLDER_KINDS,
  ...[...new Set([...Object.values(KIND_WORDS), "files"])]
    .filter((word) => word !== "source")
    .map((content) => ({
      prefix: "",
      product: "other",
      content,
      depth: 1,
      names: "",
    })),
]

/** Content that search can return, of one scope. */
export type SearchableContent = {
  kind: ContentKind
  /** The team key, channel name, repository, …; as the folder gives it. */
  scope: string
}

export type OrgContent = {
  slug: string
  workspaces: Array<{ slug: string; content: SearchableContent[] }>
  /** False when the knowledge store did not answer: `content` is empty. */
  known: boolean
}

/**
 * What the files of `folder` with the kind word `word` are. Null for a file
 * of a connector that is not its content, for example a team or a cycle.
 */
function contentOf(folder: string, word: string): SearchableContent | null {
  for (const kind of FOLDER_KINDS) {
    if (!folder.startsWith(kind.prefix)) continue
    const rest = folder.slice(kind.prefix.length)
    const below = kind.folder ?? ""
    if (rest.endsWith(below))
      return {
        kind,
        scope: rest.slice(0, rest.length - below.length).replace(/\/$/, ""),
      }
  }
  // Another layout of a connector: the kind of the files tells the content.
  const root = connectorMirrorRoot(folder)
  const kind = root
    ? FOLDER_KINDS.find(
        ({ prefix, content }) =>
          prefix.startsWith(`${root}/`) && content === word,
      )
    : otherKind(word)
  return kind ? { kind, scope: root ? "" : folder.replace(/\/$/, "") } : null
}

const otherKind = (word: string) =>
  CONTENT_KINDS.find(
    ({ product, content }) =>
      product === "other" && content === (word || "files"),
  )

/**
 * The content of one Workspace. The other files of a connector, for example
 * its teams, count only when there is nothing else.
 */
function workspaceContent(
  folders: ReadonlyArray<{ folder: string; word: string }>,
): SearchableContent[] {
  const files = folders.filter(
    // A dot folder is for tools.
    ({ folder, word }) => word !== "source" && !folder.startsWith("."),
  )
  const named = files.flatMap(
    ({ folder, word }) => contentOf(folder, word) ?? [],
  )
  const general = otherKind("files")
  return named.length === 0 && files.length > 0 && general
    ? [{ kind: general, scope: "" }]
    : named
}

/**
 * The Workspaces of one org, each with the content that a search can return
 * now. It comes only from the files that the knowledge store serves, the
 * same that a search reads. Thus a source in its first import is not in the
 * result, and content that a team syncs with its own job is. One query for
 * each table, for all Workspaces of the org. The content is not known when
 * `signal` aborts first.
 */
export async function loadOrgContent(
  org: CallOrg,
  signal: AbortSignal,
): Promise<OrgContent> {
  const rows = await withOrgDbContext(org.id, (db) =>
    db
      .select({ id: workspaces.id, slug: workspaces.slug, ...servedColumns })
      .from(workspaces)
      .where(eq(workspaces.orgId, org.id))
      .orderBy(asc(workspaces.slug)),
  )
  // A search refuses a Workspace with no published revision.
  const heads = await readyKnowledgeHeads(
    org.id,
    rows.flatMap((row) => (servedRevision(row) ? [row.id] : [])),
  )
  const slugsOnly = (known: boolean) => ({
    slug: org.slug,
    workspaces: rows.map(({ slug }) => ({ slug, content: [] })),
    known,
  })
  if (heads.size === 0) return slugsOnly(true)
  const scope = {
    orgId: org.id,
    heads: [...heads].map(([workspaceId, head]) => ({ workspaceId, ...head })),
  }
  try {
    const depths: Record<string, number> = {}
    for (const { prefix, depth } of FOLDER_KINDS) {
      const top = prefix.slice(0, prefix.indexOf("/"))
      depths[top] = Math.max(depths[top] ?? 1, depth)
    }
    const folders = await knowledgeStore().listContentFolders(
      scope,
      { depths, kindWords: KIND_WORDS },
      signal,
    )
    const byWorkspace = Map.groupBy(folders, (row) => row.workspaceId)
    const found = rows.map(({ id, slug }) => ({
      id,
      slug,
      content: workspaceContent(byWorkspace.get(id) ?? []),
    }))
    // A Slack folder can have only the id of its channel. The title of the
    // index file of the channel is its name (`#eng`). The limit comes before
    // the keys: each key is a hash. It is more than the 20 names of the text,
    // which sorts the names and says how many more there are.
    const channels = found
      .flatMap(({ id, content }) =>
        content.flatMap((item) =>
          item.kind.product === "Slack" && item.scope
            ? [{ workspaceId: id, item }]
            : [],
        ),
      )
      .slice(0, 500)
      .map(({ workspaceId, item }) => ({
        item,
        workspaceId,
        docKey: servingIdForKnowledgePath(
          workspaceId,
          `slack/channels/${item.scope}/index.md`,
        ),
      }))
    const titles = new Map(
      channels.length > 0
        ? (
            await knowledgeStore().readTitles(
              scope,
              channels.map(({ workspaceId, docKey }) => ({
                workspaceId,
                docKey,
              })),
              signal,
            )
          ).map(({ docKey, title }) => [docKey, title])
        : [],
    )
    const names = new Map(
      channels.map(({ item, docKey }) => [item, titles.get(docKey)]),
    )
    return {
      slug: org.slug,
      workspaces: found.map(({ slug, content }) => ({
        slug,
        content: content.map((item) =>
          item.kind.product === "Slack"
            ? { ...item, scope: names.get(item) ?? "" }
            : item,
        ),
      })),
      known: true,
    }
  } catch (error) {
    getLogger().warn("Could not read the content folders", {
      step: "mcp.searchable_content",
      errorType: readErrorType(error),
      // For example `SYNTAX_ERROR`. The message can quote a folder name.
      errorName: error instanceof ClickHouseError ? error.type : undefined,
    })
    return slugsOnly(false)
  }
}
