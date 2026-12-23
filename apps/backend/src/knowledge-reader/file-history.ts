import { githubMirrorRepository } from "../domain/workspaces/mirror-units.js"
import { olderProjectionCode } from "../knowledge-plane/change-set.js"
import {
  documentId,
  type KnowledgeDocument,
  PATH_CHANGES_MAX,
  type PathChange,
} from "../knowledge-store/knowledge-store.js"
import { McpToolError } from "../mcp/framework/tool-errors.js"
import type { KnowledgeHead } from "../models/knowledge-state.js"
import { bodyAfterFrontmatter } from "../services/github/pull-request-mirror/converter.js"
import { withReasons } from "./link-reasons.js"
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
  /** The first 5 issues, chat threads and docs that it links to or that link to it. */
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
  linkedRepositories: ReadonlySet<string>
}) {
  const { orgId, workspaceId, head, linkedRepositories } = input
  // Projection code 18 writes `file_changes`. A head of an earlier code has
  // no row, which is not "no history": the hourly tip check rebuilds it.
  if (olderProjectionCode(head.projectionVersion, 18))
    throw new McpToolError(
      "workspace_not_ready",
      "The file history of the Workspace is still building. Try again later, or use search_knowledge with the path of the file.",
    )
  const scope = { orgId, heads: [{ workspaceId, ...head }] }
  return {
    /**
     * The repositories of the Workspace that have a history of `path`, and
     * the count of their pull requests whose file list the mirror cut.
     */
    repositories: (repositories: string[], path: string) =>
      knowledgeStore().readPathRepositories(scope, { repositories, path }),

    /**
     * Each pull request that changed `path` (a file or a folder) in
     * `repository`, newest first. A merged rename of the file adds the pull
     * requests of its old path from before the rename. `limited`: there can
     * be older ones, which the limits of the read leave out. `movedIn`: a
     * file moved into the folder, and its earlier changes are not there.
     */
    async changes(
      repository: string,
      path: string,
    ): Promise<{ changes: PathChange[]; limited: boolean; movedIn: boolean }> {
      const found = new Map<string, PathChange>()
      let limited = false
      let movedIn = false
      let name = path
      let until: Date | null = null
      // Five renames are enough for a real file, and they bound the reads.
      for (let renames = 0; name; renames += 1) {
        const read: PathChange[] = await knowledgeStore().readPathChanges(
          scope,
          { repository, path: name, until },
        )
        if (read.length === PATH_CHANGES_MAX) limited = true
        const added = read.filter(({ docKey }) => !found.has(docKey))
        for (const change of added) found.set(change.docKey, change)
        // A rename that did not merge did not move the file.
        const previous = added
          .filter(({ state }) => state === "merged")
          .flatMap(({ changedAt, files }) =>
            files
              .filter((file) => file.path === name && file.status === "renamed")
              .map(({ previousPath }) => ({ previousPath, changedAt })),
          )[0]
        // The files of a folder have too many old paths to follow.
        if (!previous)
          movedIn = added.some(
            (change) => change.state === "merged" && change.movedIn,
          )
        if (previous && renames === 5) {
          limited = true
          break
        }
        name = previous?.previousPath ?? ""
        until = previous?.changedAt ?? null
      }
      const changes = [...found.values()].sort(
        (a, b) =>
          b.changedAt.getTime() - a.changedAt.getTime() ||
          a.docKey.localeCompare(b.docKey),
      )
      return { changes, limited, movedIn }
    },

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
      const stateOf = new Map(
        changes.map(({ docKey, state }) => [docKey, state]),
      )
      const pulls = changes.flatMap((change) => {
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
            // At most 5 for each pull request (ADR-051 section 13).
            linked: orderLinkedItems(
              (linked ?? []).filter((item) => {
                const repository = githubMirrorRepository(item.path)
                return !repository || linkedRepositories.has(repository)
              }),
            )
              .slice(0, 5)
              // The page has the exact state of its own pull requests.
              .map((item) => ({
                ...item,
                state: stateOf.get(item.docKey) ?? item.state,
              })),
          },
        ]
      })
      const linked = await withReasons(
        scope,
        pulls.map((pull) => ({
          workspaceId,
          ...pull.document,
          linked: pull.linked,
        })),
      )
      return pulls.map((pull, index) => ({
        ...pull,
        linked: linked[index] ?? [],
      }))
    },
  }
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
