import { normalizeWorkspaceRepositoryUrl } from "../domain/workspaces/slug.js"
import { olderProjectionCode } from "../knowledge-plane/change-set.js"
import {
  documentId,
  type KnowledgeDocument,
  type PathChange,
} from "../knowledge-store/knowledge-store.js"
import { McpToolError } from "../mcp/framework/tool-errors.js"
import type { KnowledgeHead } from "../models/knowledge-state.js"
import { bodyAfterFrontmatter } from "../services/github/pull-request-mirror/converter.js"
import {
  type LinkedItem,
  linkedItemsByDocument,
  orderLinkedItems,
} from "./linked-items.js"
import { knowledgeStore } from "./plane-reader.js"

/*
 * The history of a file for `file_history` (ADR-051 section 13): the
 * mirrored pull requests that changed it, from the table `file_changes` of
 * the knowledge plane. It calls no model and no Git host.
 */

/** A pull request of a history page. */
type PullRequestOfPath = PathChange & {
  document: KnowledgeDocument
  /** The start of its description, or empty. */
  passage: string
  /** The issues, chat threads and docs that it links to or that link to it. */
  linked: LinkedItem[]
}

/**
 * The reads of one Workspace at `head`. `linkedRepositories`: the URLs of
 * the repositories that the Workspace links. The mirror can hold an item of
 * another repository, which the result does not show.
 */
export function fileHistoryReader(input: {
  orgId: string
  workspaceId: string
  head: KnowledgeHead
  linkedRepositories: string[]
}) {
  const { orgId, workspaceId, head } = input
  // Projection code 18 writes `file_changes`. A head of an earlier code has
  // no row, which is not "no history": the hourly tip check rebuilds it.
  if (olderProjectionCode(head.projectionVersion, 18))
    throw new McpToolError(
      "workspace_not_ready",
      "The file history of the Workspace is still building. Try again later, or use search_knowledge with the path of the file.",
    )
  const linkedRepositories = new Set(input.linkedRepositories)
  const scope = { orgId, heads: [{ workspaceId, ...head }] }
  return {
    /**
     * Each pull request that changed `path` (a file or a folder) in one of
     * `repositories`, newest first. A merged rename of the file adds the
     * pull requests that changed its old path and that merged, or opened
     * when they did not merge, before the rename.
     */
    async changes(repositories: string[], path: string): Promise<PathChange[]> {
      const found = new Map<string, PathChange>()
      const renamedFrom = async (
        repositories: string[],
        path: string,
        until: Date | null,
        hops: number,
      ): Promise<void> => {
        const changes = (
          await knowledgeStore().readPathChanges(scope, { repositories, path })
        ).filter(
          ({ state, openedAt, changedAt }) =>
            !until || (state === "merged" ? changedAt : openedAt) <= until,
        )
        for (const change of changes)
          if (!found.has(change.docKey)) found.set(change.docKey, change)
        // Five renames are enough for a real file, and they bound the reads.
        if (hops === 5) return
        for (const { repository, state, changedAt, files } of changes) {
          const rename = files.find(
            (file) => file.path === path && file.status === "renamed",
          )
          // A rename that did not merge did not move the file.
          if (state !== "merged" || !rename?.previousPath) continue
          return renamedFrom(
            [repository],
            rename.previousPath,
            changedAt,
            hops + 1,
          )
        }
      }
      await renamedFrom(repositories, path, null, 0)
      return [...found.values()].sort(
        (a, b) =>
          b.changedAt.getTime() - a.changedAt.getTime() ||
          a.docKey.localeCompare(b.docKey),
      )
    },

    /** The pull requests whose file list stops at the limit of the mirror. */
    cutFileLists: (repositories: string[]): Promise<PathChange[]> =>
      knowledgeStore().readPathChanges(scope, { repositories, path: "" }),

    /** `changes` with the title, the passage and the linked items of each. */
    async pullRequests(
      changes: readonly PathChange[],
    ): Promise<PullRequestOfPath[]> {
      const refs = changes.map(({ docKey }) => ({ workspaceId, docKey }))
      const { documents, openings, relations } =
        await knowledgeStore().readHistoryPage(scope, refs)
      const documentOf = new Map(
        documents.map(({ document }) => [document.docKey, document]),
      )
      const textsOf = new Map(
        openings.map(({ docKey, texts }) => [docKey, texts]),
      )
      const linkedOf = linkedItemsByDocument(relations, () => "PullRequest")
      return changes.flatMap((change) => {
        const document = documentOf.get(change.docKey)
        if (!document) return []
        const linked = linkedOf.get(
          documentId({ workspaceId, docKey: change.docKey }),
        )
        return [
          {
            ...change,
            document,
            passage: descriptionOf(textsOf.get(change.docKey) ?? []),
            // Group 2 has the packages that the pull request changed.
            linked: orderLinkedItems(
              (linked ?? []).filter((item) => {
                const repository = mirroredRepository(item.path)
                return (
                  item.group < 2 &&
                  (!repository || linkedRepositories.has(repository))
                )
              }),
            ),
          },
        ]
      })
    },
  }
}

/** The repository URL of an issue or a pull request of the mirror, else null. */
function mirroredRepository(path: string): string | null {
  const name = /^github\/(?:issues|pulls)\/([^/]+\/[^/]+)\//i.exec(path)?.[1]
  return name
    ? normalizeWorkspaceRepositoryUrl(`https://github.com/${name}`)
    : null
}

/**
 * The description of a pull request from its first chunks. The text of a
 * chunk starts with a line of its title and headings, and the mirror file
 * has the title as a heading before the description.
 */
function descriptionOf(texts: readonly string[]): string {
  const text = texts.map((text) => text.slice(text.indexOf("\n\n") + 2))
  // The comments of a pull request template and the images say nothing to an
  // agent, and they can fill the passage.
  const description = bodyAfterFrontmatter(text.join("\n\n"))
    .replace(/\r/g, "")
    .replace(/<!--[\s\S]*?-->|<img\b[^>]*>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  return description === "_No description._" ? "" : description
}
