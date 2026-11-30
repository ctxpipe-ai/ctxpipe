import { and, eq, sql } from "drizzle-orm"
import { z } from "zod"

import { withOrgDbContext } from "../../db/client.js"
import { workspaceKnowledgeUnits } from "../../db/schema/workspaces.js"
import {
  CodesearchCheckoutError,
  globCheckoutFiles,
} from "../../domain/codeIngestion/codesearchClient.js"
import { selectKnowledgeReader } from "../../knowledge-reader/knowledge-reader.js"
import {
  listPlaneUnitFiles,
  type UnitFile,
} from "../../knowledge-reader/plane-files.js"
import { knowledgeViewKey } from "../../models/knowledge-state.js"
import { log } from "../../observability/logger.js"
import { fitPage } from "../framework/budget.js"
import {
  requireServed,
  resolveCallWorkspaceOrOnly,
} from "../framework/call-workspace.js"
import { decodeCursor, encodeCursor } from "../framework/cursor.js"
import {
  type KnowledgeNotice,
  knowledgeNoticesSchema,
  legacyKnowledgeNotices,
  withNotices,
} from "../framework/legacy-knowledge.js"
import {
  pathGlobRegex,
  requireLinkedRepository,
} from "../framework/org-code.js"
import { checkPath, checkRepositoryPath } from "../framework/refs.js"
import {
  excludeRepositoriesSchema,
  servedSchema,
  branchArgument,
  workspaceArgument,
} from "../framework/schemas.js"
import { McpToolError } from "../framework/tool-errors.js"
import { defineMcpReadTool } from "../framework/tool-registry.js"

/** Entries that one codesearch glob gives at most. */
const GLOB_LIMIT = 5_000
/** Folders beside a listed folder that a result names at most. */
const SIBLING_LIMIT = 50

type Entry = {
  path: string
  type: "file" | "dir"
  ref?: string
  size?: number
  units?: number
}

/** A brace glob for the entries at most `depth` levels below a folder. */
function depthPattern(depth: number): string {
  const levels = Array.from({ length: depth }, (_, index) =>
    Array.from({ length: index + 1 }, () => "*").join("/"),
  )
  return levels.length === 1 ? "*" : `{${levels.join(",")}}`
}

function folderNotFound(
  path: string,
  repository: string | undefined,
): McpToolError {
  // Without repository, the agent often names a folder of a linked repository.
  const where =
    repository === undefined
      ? " in the Workspace repository (knowledge units). For a folder of a linked repository, send repository."
      : "."
  return new McpToolError(
    "unknown_ref",
    `No folder "${path}"${where} Call list_files without path to see the top level.`,
  )
}

/** Path order, so that the entries of a folder come after it. */
function sortEntries(entries: Entry[]): Entry[] {
  return entries.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  )
}

/** The unit paths below `folder` in the projection, with the size of each body. */
async function listUnitRows(
  orgId: string,
  workspaceId: string,
  folder: string,
): Promise<UnitFile[]> {
  const prefix = folder ? `${folder}/` : ""
  return withOrgDbContext(orgId, (db) =>
    db
      .select({
        path: workspaceKnowledgeUnits.path,
        size: sql<number>`octet_length(${workspaceKnowledgeUnits.body})`,
      })
      .from(workspaceKnowledgeUnits)
      .where(
        and(
          eq(workspaceKnowledgeUnits.orgId, orgId),
          eq(workspaceKnowledgeUnits.workspaceId, workspaceId),
          sql`starts_with(${workspaceKnowledgeUnits.path}, ${prefix})`,
        ),
      ),
  )
}

/**
 * The entries at most `depth` levels below `folder` among the unit files
 * below it. A file has its size in bytes; a folder has the number of units
 * below it, at any depth.
 */
function folderEntries(
  units: readonly UnitFile[],
  folder: string,
  depth: number,
): Entry[] {
  const prefix = folder ? `${folder}/` : ""
  const entries = new Map<string, Entry>()
  for (const unit of units) {
    const parts = unit.path.slice(prefix.length).split("/")
    if (parts.some((part) => !part)) continue
    for (let level = 1; level <= Math.min(depth, parts.length); level++) {
      const path = `${prefix}${parts.slice(0, level).join("/")}`
      if (level === parts.length) {
        entries.set(path, { path, type: "file", ref: path, size: unit.size })
      } else {
        const dir = entries.get(path) ?? { path, type: "dir", units: 0 }
        dir.units = (dir.units ?? 0) + 1
        entries.set(path, dir)
      }
    }
  }
  return [...entries.values()]
}

export const listFilesTool = defineMcpReadTool({
  name: "list_files",
  title: "List files",
  description: [
    "List a folder tree of the Workspace repository (knowledge units) or of a linked repository, two levels deep by default. A unit folder shows how many units it holds.",
    "Without repository, it lists the Workspace repository. With repository (handle or git URL), it lists that linked repository.",
    "Each file has a ref for read_file. Send path to go into a folder, and cursor for the next page. A folder of a linked repository also shows the folders beside it.",
    "Do not list the repository you have open locally: pass it in excludeRepositories.",
  ].join(" "),
  org: "required",
  inputShape: {
    workspace: workspaceArgument
      .optional()
      .describe(
        "Workspace slug from list_workspaces. Omit it when the org has only one Workspace.",
      ),
    branch: branchArgument.describe(
      "For the Workspace repository: a branch of it. Default: the default branch. A branch can be listed after a commit on it is projected.",
    ),
    repository: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe(
        "Linked repository handle (owner/name, or the name alone when one linked repository has it) or git URL. Omit for the Workspace repository.",
      ),
    path: z
      .string()
      .max(1_024)
      .optional()
      .describe(
        "Folder to list, relative to the repository root. Default: the root.",
      ),
    depth: z
      .number()
      .int()
      .min(1)
      .max(5)
      .default(2)
      .describe("Folder levels to list below path. Default 2, at most 5."),
    glob: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe(
        "Only files whose path below path matches this glob, such as **/*.md, at any depth: depth does not apply. With glob, folders are not listed.",
      ),
    limit: z.number().int().min(1).max(500).optional().describe("Default 200."),
    cursor: z
      .string()
      .max(2_048)
      .optional()
      .describe("The cursor of the last result, for the next page."),
    excludeRepositories: excludeRepositoriesSchema.optional(),
  },
  outputSchema: z.object({
    repository: z
      .string()
      .nullable()
      .describe(
        "Handle of the listed repository; null for the Workspace repository.",
      ),
    path: z.string(),
    served: servedSchema,
    entries: z.array(
      z.object({
        path: z.string(),
        type: z.enum(["file", "dir"]),
        ref: z.string().optional(),
        size: z
          .number()
          .int()
          .optional()
          .describe("Bytes of a knowledge unit file."),
        units: z
          .number()
          .int()
          .optional()
          .describe("Knowledge units below a Workspace repository folder."),
      }),
    ),
    siblingFolders: z
      .array(z.string())
      .optional()
      .describe(
        "For a folder of a linked repository: the other folders in its parent folder.",
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        "The folder has more entries than one listing holds, or an entry was cut.",
      ),
    cursor: z.string().optional(),
    notices: knowledgeNoticesSchema,
  }),
  describeResult: ({ entries }) => ({ count: entries.length }),
  async run(input, { org }) {
    const trimmed = (input.path ?? "").replace(/\/+$/, "")
    const folder =
      trimmed === ""
        ? ""
        : input.repository === undefined
          ? checkPath(trimmed, input.path ?? "")
          : checkRepositoryPath(trimmed, input.path ?? "")
    const workspace = await resolveCallWorkspaceOrOnly(org, input.workspace)
    const workspaceServed = requireServed(workspace)

    let handle: string | null = null
    let served: z.infer<typeof servedSchema> = workspaceServed
    // The key of the listed view, for the cursor (`knowledgeViewKey`).
    let viewKey = workspaceServed.sha
    let entries: Entry[]
    let siblingFolders: string[] = []
    let listTruncated = false
    // The main-era knowledge that the plane does not list (CTX-1715).
    let notices: KnowledgeNotice[] = []
    if (input.repository === undefined) {
      const { planeHeads } = await selectKnowledgeReader(
        org.id,
        [workspace.id],
        input.branch,
      )
      const planeHead = planeHeads.get(workspace.id)
      notices = legacyKnowledgeNotices([workspace], planeHeads)
      if (planeHead) {
        viewKey = knowledgeViewKey(planeHead)
        served = {
          branch: input.branch ?? workspaceServed.branch,
          sha: planeHead.sha,
        }
      }
      entries = folderEntries(
        planeHead
          ? await listPlaneUnitFiles({
              orgId: org.id,
              workspaceId: workspace.id,
              head: planeHead,
              folder,
            })
          : await listUnitRows(org.id, workspace.id, folder),
        folder,
        // A glob matches at any depth.
        input.glob ? Number.POSITIVE_INFINITY : input.depth,
      )
    } else {
      const repository = await requireLinkedRepository(
        org,
        workspace,
        input.repository,
        input.excludeRepositories ?? [],
      )
      handle = repository.handle
      served = { branch: repository.branch, sha: repository.sha }
      viewKey = repository.sha
      // The related files are often in a folder beside the listed one. A
      // shell user sees them with one `ls` of several folders; name them.
      const parent = folder.split("/").slice(0, -1).join("/")
      const siblings =
        folder === ""
          ? Promise.resolve([])
          : globCheckoutFiles({
              repositoryId: repository.repositoryId,
              orgId: org.id,
              sha: repository.sha,
              request: { pattern: "*", path: parent, limit: GLOB_LIMIT },
            }).then(
              (found) =>
                found.entries
                  .filter((entry) => entry.type === "dir")
                  .map((entry) => entry.path)
                  .filter((path) => path !== folder)
                  .sort()
                  .slice(0, SIBLING_LIMIT),
              // The listing does not need them.
              () => [],
            )
      try {
        const found = await globCheckoutFiles({
          repositoryId: repository.repositoryId,
          orgId: org.id,
          sha: repository.sha,
          // A glob matches at any depth, so it goes to codesearch as it is.
          request: {
            pattern: input.glob ?? depthPattern(input.depth),
            path: folder,
            onlyFiles: input.glob !== undefined,
            dot: true,
            limit: GLOB_LIMIT,
          },
        })
        listTruncated = found.truncated
        entries = found.entries.map((entry) =>
          entry.type === "dir"
            ? { path: entry.path, type: "dir" }
            : {
                path: entry.path,
                type: "file",
                ref: `${repository.handle}:${entry.path}`,
              },
        )
        siblingFolders = await siblings
      } catch (error) {
        if (error instanceof CodesearchCheckoutError && error.status === 404) {
          throw folderNotFound(folder, input.repository)
        }
        log.warn({
          step: "mcp.list_files.codesearch_failed",
          repositoryId: repository.repositoryId,
        })
        throw new McpToolError(
          "internal",
          "Code search is not available at the moment. Try again.",
        )
      }
    }
    // Codesearch gives 404 for a missing folder. A glob that matches no file
    // of a folder that exists gives no entries.
    const globbedCheckout = input.repository !== undefined && input.glob
    if (entries.length === 0 && folder !== "" && !globbedCheckout)
      throw withNotices(folderNotFound(folder, input.repository), notices)
    if (input.glob) {
      const match = new RegExp(pathGlobRegex(input.glob))
      const prefix = folder ? `${folder}/` : ""
      entries = entries.filter(
        (entry) =>
          entry.type === "file" && match.test(entry.path.slice(prefix.length)),
      )
    }

    const binding = {
      orgId: org.id,
      workspaceId: workspace.id,
      sha: viewKey,
      scope: JSON.stringify([
        "list_files",
        handle,
        folder,
        input.depth,
        input.glob ?? null,
      ]),
    }
    const offset = input.cursor ? decodeCursor(input.cursor, binding) : 0
    const page = fitPage(sortEntries(entries), {
      offset,
      limit: input.limit ?? 200,
      maxTokens: 3_000,
      result: (fitted) => ({
        repository: handle,
        path: folder,
        served,
        entries: fitted,
        ...(siblingFolders.length ? { siblingFolders } : {}),
        truncated: true,
        ...(notices.length ? { notices } : {}),
      }),
    })
    const truncated = listTruncated || page.cut
    return {
      repository: handle,
      path: folder,
      served,
      entries: page.page,
      ...(siblingFolders.length ? { siblingFolders } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(page.nextOffset === null
        ? {}
        : { cursor: encodeCursor({ ...binding, offset: page.nextOffset }) }),
      ...(notices.length ? { notices } : {}),
    }
  },
})
