import { z } from "zod"

import { fileHistoryReader } from "../../knowledge-reader/file-history.js"
import { servedKnowledgeHead } from "../../knowledge-reader/knowledge-reader.js"
import { PATH_CHANGES_MAX } from "../../knowledge-store/knowledge-store.js"
import { knowledgeViewKey } from "../../models/knowledge-state.js"
import { GITHUB_PR_LIST_MAX } from "../../services/github/pull-request-mirror/types.js"
import {
  fitPage,
  fitsBudget,
  HARD_CAP_CHARS,
  truncateText,
} from "../framework/budget.js"
import {
  capList,
  loadWorkspaceHandles,
  requireServed,
  resolveCallWorkspaceOrOnly,
} from "../framework/call-workspace.js"
import { decodeCursor, encodeCursor } from "../framework/cursor.js"
import { parseRef } from "../framework/refs.js"
import {
  addReasons,
  linkedOutput,
  linkedSchema,
  servedSchema,
  withoutReasons,
  workspaceArgument,
} from "../framework/schemas.js"
import { McpToolError } from "../framework/tool-errors.js"
import { defineMcpReadTool } from "../framework/tool-registry.js"

const pullRequestSchema = z.object({
  ref: z.string(),
  title: z.string(),
  state: z
    .enum(["merged", "open", "closed without a merge"])
    .describe("closed without a merge: an attempt that was dropped."),
  date: z.string().describe("The merge time, else the last update (ISO 8601)."),
  files: z
    .array(
      z.object({
        path: z.string(),
        status: z.string(),
        previousPath: z.string().optional(),
      }),
    )
    .describe("What it did to the file. For a folder: at most 5 files."),
  moreFiles: z
    .number()
    .int()
    .optional()
    .describe("The count of the other files that it changed in the folder."),
  passage: z
    .string()
    .optional()
    .describe("The start of its description: what it changed and why."),
  linked: linkedSchema.optional(),
})

export const fileHistoryTool = defineMcpReadTool({
  name: "file_history",
  title: "File history",
  description:
    "Find why a file is the way it is: the pull requests that changed it, newest first, also the ones that were closed without a merge. Each gives the passage that says what it changed and why, and its linked items: the issues that it closes, the chat threads and the docs. Use it before you change a file, to see what was decided and what was tried and dropped, and when the question is why code is the way it is. It is made for the repository that you have open too: git blame gives the commit, and this gives the discussion behind it. Give the path from the repository root. A folder gives the pull requests that changed a file in it. Open a ref with read_file for the reviews and the full discussion.",
  alwaysLoad: true,
  workspaceContent: true,
  org: "one",
  inputShape: {
    path: z
      .string()
      .trim()
      .min(1)
      .max(1_024)
      .describe(
        "Path of a file or a folder from the repository root, for example src/limits.ts.",
      ),
    repository: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe(
        "Repository handle (owner/name, or the name alone when one repository of the Workspace has it) or git URL. Omit it when only one repository of the Workspace has the path.",
      ),
    workspace: workspaceArgument
      .optional()
      .describe(
        "Workspace slug from list_workspaces. Omit it when the org has only one Workspace.",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(10)
      .describe("Pull requests in one page. Default 10, at most 20."),
    cursor: z
      .string()
      .max(2_048)
      .optional()
      .describe("The cursor of the last result, for the next page."),
  },
  outputSchema: z.object({
    workspace: z.string(),
    served: servedSchema,
    repository: z.string().optional(),
    path: z.string(),
    noHistory: z
      .string()
      .optional()
      .describe("Set when no mirrored pull request changed the path."),
    incomplete: z
      .string()
      .optional()
      .describe("Set when pullRequests can miss a change, with the reason."),
    pullRequests: z.array(pullRequestSchema),
    cursor: z.string().optional(),
    truncated: z.boolean().optional(),
  }),
  describeResult: ({ pullRequests }) => ({ count: pullRequests.length }),
  async run(input, { org }) {
    const workspace = await resolveCallWorkspaceOrOnly(org, input.workspace)
    requireServed(workspace)
    const [head, { handles, linked, linkedUrls }] = await Promise.all([
      servedKnowledgeHead(org.id, workspace.id),
      loadWorkspaceHandles(org, workspace.id),
    ])
    // A ref of search_code (`owner/name:path`) names its repository too.
    const asked = parseRef(
      input.path.replace(/^(?:\.\/)+/, "").replace(/\/+$/, ""),
      handles,
      linked,
    )
    const { path } = asked
    const named =
      input.repository ?? (asked.kind === "file" ? asked.handle : undefined)
    const only = named && handles.resolve(named, linked)
    if (only && !linkedUrls.has(only.url))
      throw new McpToolError(
        "repository_not_found",
        `The Workspace does not link "${named}". Call list_workspaces with the workspace to see its repositories.`,
      )
    const linkedRepositories = handles
      .list()
      .filter(({ url }) => linkedUrls.has(url))
    const repositories = only ? [only] : linkedRepositories
    const history = fileHistoryReader({
      orgId: org.id,
      workspaceId: workspace.id,
      head,
      linkedRepositories: linkedUrls,
    })
    const [one, ...more] = repositories
    const [withPath, early] = await Promise.all([
      history.repositories(
        repositories.map(({ url }) => url),
        path,
      ),
      // One repository needs no choice, so its two reads go together.
      one && !more.length ? history.changes(one.url, path) : null,
    ])
    const [found, ...others] = repositories.filter(({ url }) =>
      withPath.some((row) => row.repository === url && row.hasPath),
    )
    if (found && others.length)
      throw new McpToolError(
        "ambiguous_repository",
        `More than one repository has a history of "${path}". Name one in repository: ${capList(
          [found, ...others].map(({ handle }) => handle),
          "call list_workspaces",
        )}.`,
      )
    const { changes, limited, movedIn } =
      early ??
      (found
        ? await history.changes(found.url, path)
        : { changes: [], limited: false, movedIn: false })
    const { cursor, ...parameters } = input
    const binding = {
      orgId: org.id,
      workspaceId: workspace.id,
      scope: JSON.stringify(["file_history", parameters]),
      sha: knowledgeViewKey(head),
    }
    const offset = cursor ? decodeCursor(cursor, binding) : 0
    const items = (
      await history.pullRequests(changes.slice(offset, offset + input.limit))
    ).map(({ document, passage, linked: linkedItems, ...change }) => ({
      ref: document.path,
      title: truncateText(document.title, 200),
      state:
        change.state === "closed"
          ? ("closed without a merge" as const)
          : change.state,
      date: change.changedAt.toISOString(),
      files: change.files.map(({ previousPath, ...file }) => ({
        ...file,
        ...(previousPath ? { previousPath } : {}),
      })),
      ...(change.fileCount > change.files.length
        ? { moreFiles: change.fileCount - change.files.length }
        : {}),
      ...(passage ? { passage: truncateText(passage, 700) } : {}),
      ...(linkedItems.length ? { linked: linkedOutput(linkedItems, 5) } : {}),
    }))
    const repository = found ?? only
    const cut = withPath
      .filter((row) => !repository || row.repository === repository.url)
      .reduce((sum, row) => sum + row.cutFileLists, 0)
    const files = GITHUB_PR_LIST_MAX.toLocaleString("en-US")
    const incomplete = [
      limited
        ? `The path can have older pull requests: ctxpipe reads the newest ${PATH_CHANGES_MAX.toLocaleString("en-US")} for each name of a file, and it follows 5 renames.`
        : "",
      movedIn
        ? "A file moved into the folder: its changes from before that are not here. Ask for the path of the file to see them."
        : "",
      cut
        ? `ctxpipe has only the first ${files} files of ${cut} large pull request${cut === 1 ? "" : "s"}, so a change of this path in ${cut === 1 ? "it" : "them"} can be missing.`
        : "",
    ]
      .filter(Boolean)
      .join(" ")
    const build = (page: typeof items) => ({
      workspace: workspace.slug,
      // The plane serves the SHA of its last full run of the branch.
      served: { branch: head.branch, sha: head.sha },
      ...(repository ? { repository: repository.handle } : {}),
      path,
      ...(changes.length
        ? {}
        : {
            noHistory: `No pull request in ctxpipe changed "${path}"${only ? ` in ${only.handle}` : " in the repositories of the Workspace"}. ctxpipe has the closed pull requests of a repository, merged or not: the newest 200 at the time that it was linked, and each later one, with at most ${files} files each. Check the path, or search_knowledge with the name of the file.`,
          }),
      ...(incomplete ? { incomplete } : {}),
      pullRequests: page,
    })
    const { page, nextOffset, truncated } = fitPage(items.map(withoutReasons), {
      limit: input.limit,
      maxTokens: 4_000,
      result: build,
      // The ref, the title, the state and the date always stay.
      shrink: ({ linked: links = [], ...item }) => {
        if (item.files.length > 1)
          return {
            ...item,
            files: item.files.slice(0, -1),
            moreFiles: (item.moreFiles ?? 0) + 1,
            linked: links,
          }
        if (links.length) return { ...item, linked: links.slice(0, -1) }
        const { passage, ...identity } = item
        if (passage !== undefined) return identity
        return item.files.length
          ? { ...item, files: [], moreFiles: (item.moreFiles ?? 0) + 1 }
          : null
      },
    })
    const next = offset + (nextOffset ?? items.length)
    return {
      ...build(
        addReasons(page, items, (filled) =>
          fitsBudget(build(filled), {
            maxTokens: 4_000,
            maxChars: HARD_CAP_CHARS,
          }),
        ),
      ),
      ...(next < changes.length
        ? { cursor: encodeCursor({ ...binding, offset: next }) }
        : {}),
      ...(truncated ? { truncated: true } : {}),
    }
  },
})
