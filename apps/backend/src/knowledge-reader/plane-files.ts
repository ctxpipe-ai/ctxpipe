import { eq } from "drizzle-orm"

import { parseEnv } from "../config/env.js"
import { withOrgDbContext } from "../db/client.js"
import { workspaces } from "../db/schema/workspaces.js"
import {
  SOURCES_FOLDER_PREFIX,
  SOURCES_TREE_READ,
  splitSourcesTree,
} from "../domain/workspace-sources/source-tree.js"
import { foldPath } from "../domain/workspaces/case-duplicates.js"
import {
  type HydrateUnit,
  hydrateKnowledgeTree,
  servingIdForKnowledgePath,
} from "../domain/workspaces/hydrate.js"
import { resolveRepositoryReadCredential } from "../domain/workspaces/resolve-revision.js"
import { workspaceRevisionSchema } from "../domain/workspaces/revision.js"
import { workspaceRootPath } from "../domain/workspaces/root-path.js"
import type { DocumentTimes } from "../domain/workspaces/source-time.js"
import { documentId } from "../knowledge-store/knowledge-store.js"
import { McpToolError } from "../mcp/framework/tool-errors.js"
import type { KnowledgeHead } from "../models/knowledge-state.js"
import { log } from "../observability/logger.js"
import { listMarkdownFilesAtGitSha } from "../services/git/clone-tree.js"
import { withReasons } from "./link-reasons.js"
import {
  type LinkedItem,
  linkedItemsByDocument,
  orderLinkedItems,
} from "./linked-items.js"
import { beforeDeadline } from "./orchestrator.js"
import { knowledgeStore } from "./plane-reader.js"

/*
 * The file reads of `read_file` and `list_files` on the knowledge plane
 * (CTX-1409). The plane keeps chunks, not full bodies, and Git is the source
 * of truth (ADR-067). Thus the text comes from the Workspace repository at
 * the SHA that the plane serves (`knowledge_state.last_sha`). The hydrate
 * parse decides which files are units, as on the old stack.
 */

/** A unit file of a folder listing, with the size of its body in bytes. */
export type UnitFile = { path: string; size: number }

/** The remote, its read token and the root folder of the Workspace repository. */
async function workspaceRepository(orgId: string, workspaceId: string) {
  const [row] = await withOrgDbContext(orgId, (db) =>
    db
      .select({ activeRevision: workspaces.activeRevision })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1),
  )
  const revision = workspaceRevisionSchema.safeParse(row?.activeRevision)
  if (!revision.success)
    throw new Error("A Workspace on the knowledge plane has no revision")
  const token = await resolveRepositoryReadCredential({
    orgId,
    env: parseEnv(process.env),
    remote: revision.data.remote,
  })
  return {
    url: revision.data.remote.url,
    token,
    root: workspaceRootPath(revision.data),
  }
}

/** Run a Git read; a failure of the Git host is a retryable tool error. */
async function gitRead<T>(
  step: string,
  workspaceId: string,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read()
  } catch (error) {
    log.warn({
      step,
      workspaceId,
      message: error instanceof Error ? error.message : String(error),
    })
    throw new McpToolError(
      "internal",
      "The Workspace repository is not available at the moment. Try again.",
    )
  }
}

/** The read scope of one Workspace at `head`. */
const scopeOf = (orgId: string, workspaceId: string, head: KnowledgeHead) => ({
  orgId,
  heads: [{ workspaceId, ...head }],
})

/** A unit that `readPlaneUnits` read. */
export type PlaneUnit = {
  unit: HydrateUnit
  times: DocumentTimes<Date>
  /** The tip of the read. */
  sha: string
  /** The first 8 linked items of the unit, in the order of a read. */
  linked: LinkedItem[]
}

/**
 * The units at `paths` in the view of `head`, each from the Workspace Git at
 * the tip that the view takes the file from: one promise for each path, in
 * the order of `paths`. A path gives null when the file is not there or is
 * not a unit. A failed Git fetch of one tip fails only the paths of that
 * tip. `times` are the times of its tree row (CTX-1710), as in the other
 * results of the plane; without a row they are null.
 *
 * All the paths share one read of the documents, one read of the links and
 * one Git fetch for each tip, because each Git fetch gets the whole tree of
 * the tip (CTX-1907). On a branch head, each path also reads its view row.
 */
export async function readPlaneUnits(input: {
  orgId: string
  workspaceId: string
  /** The head that the plane serves. */
  head: KnowledgeHead
  /** The paths from the Workspace root. */
  paths: readonly string[]
}): Promise<Promise<PlaneUnit | null>[]> {
  const { orgId, workspaceId, head } = input
  const scope = scopeOf(orgId, workspaceId, head)
  // A path that differs from another only in case reads the copy that the
  // view shows (CTX-1697).
  const documents = new Map(
    (
      await knowledgeStore().readDocuments(
        scope,
        input.paths.map((path) => ({
          workspaceId,
          docKey: servingIdForKnowledgePath(workspaceId, path),
        })),
      )
    ).map(({ document }) => [foldPath(document.path), document]),
  )
  const reads = await Promise.all(
    input.paths.map(async (asked) => {
      const document = documents.get(foldPath(asked))
      const path = document?.path ?? asked
      if (!head.base) return { path, document, sha: head.sha }
      const row = (await knowledgeStore().listViewFiles(scope, path)).find(
        (file) => file.path === path,
      )
      if (!row) return null
      // The tip of the branch for a row of its overlay, else the tip of the
      // default branch (ADR-071 decision 6).
      return {
        path,
        document,
        sha: row.branch === head.branch ? head.sha : head.base.sha,
      }
    }),
  )
  const refOf = (read: NonNullable<(typeof reads)[number]>) => ({
    workspaceId,
    docKey:
      read.document?.docKey ??
      servingIdForKnowledgePath(workspaceId, read.path),
  })
  const found = reads.filter((read) => read !== null)
  // The linked items come from the plane, while Git gives the text. A read
  // of the links that fails or takes more than 3 s gives units with no
  // linked items, not a failed read.
  const kinds = new Map(
    found.map((read) => [documentId(refOf(read)), read.document?.kind]),
  )
  const linked = beforeDeadline(performance.now() + 3_000, () =>
    knowledgeStore().readFrontier(scope, found.map(refOf), "links"),
  )
    .then(async (relations) => {
      const linkedOf = linkedItemsByDocument(relations, (key) => kinds.get(key))
      const units = found.map((read) => {
        const ref = refOf(read)
        return {
          ...ref,
          path: read.path,
          title: read.document?.title ?? null,
          // At most 8 for each unit (ADR-051 section 12).
          linked: orderLinkedItems(linkedOf.get(documentId(ref)) ?? []).slice(
            0,
            8,
          ),
        }
      })
      const linked = await withReasons(scope, units)
      return new Map(
        units.map((unit, index) => [documentId(unit), linked[index] ?? []]),
      )
    })
    .catch((error: unknown) => {
      log.warn({
        step: "mcp.read_file.links_failed",
        workspaceId,
        message: error instanceof Error ? error.message : String(error),
      })
      return new Map<string, LinkedItem[]>()
    })
  const repository = await workspaceRepository(orgId, workspaceId)
  // One fetch and one parse for each tip: the unit files, and the files
  // under `sources/` (the `CHANGED` and `FROM_SOURCE` claims of a unit come
  // from them, so the parse gets them too, as the hydrate does).
  const unitsAt = new Map(
    [...new Set(found.map((read) => read.sha))].map((sha) => {
      const paths = new Set(
        found.filter((read) => read.sha === sha).map((read) => read.path),
      )
      const parsed = gitRead("mcp.read_file.git_failed", workspaceId, () =>
        listMarkdownFilesAtGitSha({
          ...SOURCES_TREE_READ,
          prefix: SOURCES_FOLDER_PREFIX,
          readPaths: [...paths],
          url: repository.url,
          sha,
          token: repository.token,
          root: repository.root,
        }),
      ).then((tree) => {
        const sources = splitSourcesTree(
          tree.filter((file) => file.path.startsWith(SOURCES_FOLDER_PREFIX)),
        )
        return new Map(
          hydrateKnowledgeTree({
            workspaceId,
            workspaceUrl: repository.url,
            files: [
              ...tree.filter((file) => paths.has(file.path)),
              ...sources.files.filter((source) => !paths.has(source.path)),
            ].map(({ path, content }) => ({ path, content })),
            sourceFiles: sources.sourceFiles,
            anyCase: true,
          }).units.map((unit) => [unit.path, unit]),
        )
      })
      return [sha, parsed] as const
    }),
  )
  return reads.map(async (read) => {
    if (!read) return null
    const { path, document, sha } = read
    const unit = (await unitsAt.get(sha))?.get(path)
    const linkedOf = await linked
    if (!unit) return null
    return {
      unit,
      times: {
        createdAt: document?.createdAt ?? null,
        updatedAt: document?.updatedAt ?? null,
        expiresAt: document?.expiresAt ?? null,
      },
      sha,
      linked: linkedOf.get(documentId(refOf(read))) ?? [],
    }
  })
}

/**
 * The unit files below `folder` (`""` is the root) in the view of `head`:
 * the files of the view, each from the units at the tip that the view takes
 * it from. The view shows one path of the paths that differ only in case.
 */
export async function listPlaneUnitFiles(input: {
  orgId: string
  workspaceId: string
  head: KnowledgeHead
  folder: string
}): Promise<UnitFile[]> {
  const { orgId, workspaceId, head, folder } = input
  const repository = await workspaceRepository(orgId, workspaceId)
  /** The units at `sha`; with `onlyPaths`, of these paths only. */
  const unitsAt = async (sha: string, onlyPaths?: ReadonlySet<string>) => {
    const files = await gitRead("mcp.list_files.git_failed", workspaceId, () =>
      listMarkdownFilesAtGitSha({
        url: repository.url,
        sha,
        token: repository.token,
        root: repository.root,
        ...(folder ? { prefix: `${folder}/` } : {}),
        ...(onlyPaths ? { onlyPaths } : {}),
        anyCase: true,
      }),
    )
    return hydrateKnowledgeTree({
      workspaceId,
      files,
      anyCase: true,
    }).units.map((unit) => ({
      path: unit.path,
      size: Buffer.byteLength(unit.body),
    }))
  }
  // The paths of the view: one path for paths that differ only in case
  // (CTX-1697), and for an overlay the files of both branches. A default
  // branch with no case duplicate lists its tip.
  const { base } = head
  if (!base && head.caseDuplicateRows === 0) return unitsAt(head.sha)
  const view = await knowledgeStore().listViewFiles(
    scopeOf(orgId, workspaceId, head),
    folder ? `${folder}/` : "",
  )
  // Each tip gives only the paths whose row of the view is of its branch,
  // and a tip that gives none is not read.
  const from = async (tip: { branch: string; sha: string }) => {
    const paths = new Set(
      view.flatMap((file) => (file.branch === tip.branch ? [file.path] : [])),
    )
    return paths.size > 0 ? unitsAt(tip.sha, paths) : []
  }
  const [own, below] = await Promise.all([from(head), base ? from(base) : []])
  return [...own, ...below].sort((a, b) => a.path.localeCompare(b.path))
}
