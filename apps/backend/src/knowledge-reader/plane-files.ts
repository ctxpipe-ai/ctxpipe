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
import { FROM_SOURCE_PREDICATE } from "../domain/workspaces/graph-relevance.js"
import {
  type HydrateUnit,
  hydrateKnowledgeTree,
  servingIdForKnowledgePath,
} from "../domain/workspaces/hydrate.js"
import { resolveRepositoryReadCredential } from "../domain/workspaces/resolve-revision.js"
import { workspaceRevisionSchema } from "../domain/workspaces/revision.js"
import {
  workspaceRepositoryPath,
  workspaceRootPath,
} from "../domain/workspaces/root-path.js"
import type { DocumentTimes } from "../domain/workspaces/source-time.js"
import type { FrontierRelation } from "../knowledge-store/knowledge-store.js"
import { McpToolError } from "../mcp/framework/tool-errors.js"
import type { KnowledgeHead } from "../models/knowledge-state.js"
import { log } from "../observability/logger.js"
import {
  listMarkdownFilesAtGitSha,
  readFileAtGitSha,
} from "../services/git/clone-tree.js"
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

/**
 * The unit at `path` in the view of `head`, from the Workspace Git at the tip
 * that the view takes the file from, or null when the file is not there or
 * is not a unit. `times` are the times of its tree row (CTX-1710), as in
 * the other results of the plane; without a row they are null. `sha` is the
 * tip of the read.
 */
export async function readPlaneUnit(input: {
  orgId: string
  workspaceId: string
  /** The head that the plane serves. */
  head: KnowledgeHead
  /** The path from the Workspace root. */
  path: string
}): Promise<{
  unit: HydrateUnit
  times: DocumentTimes<Date>
  sha: string
} | null> {
  const { orgId, workspaceId, head } = input
  const scope = scopeOf(orgId, workspaceId, head)
  // A path that differs from another only in case reads the copy that the
  // view shows (CTX-1697).
  const [document] = await knowledgeStore().readDocuments(scope, [
    { workspaceId, docKey: servingIdForKnowledgePath(workspaceId, input.path) },
  ])
  const path =
    document && foldPath(document.document.path) === foldPath(input.path)
      ? document.document.path
      : input.path
  let sha = head.sha
  if (head.base) {
    const row = (await knowledgeStore().listViewFiles(scope, path)).find(
      (file) => file.path === path,
    )
    if (!row) return null
    // The tip of the branch for a row of its overlay, else the tip of the
    // default branch (ADR-071 decision 6).
    if (row.branch !== head.branch) sha = head.base.sha
  }
  const repository = await workspaceRepository(orgId, workspaceId)
  // The `CHANGED` and `FROM_SOURCE` claims of a unit come from the files
  // under `sources/`, so the parse gets them too, as the hydrate does.
  const [file, sourcesTree] = await gitRead(
    "mcp.read_file.git_failed",
    workspaceId,
    () =>
      Promise.all([
        readFileAtGitSha({
          url: repository.url,
          sha,
          path: workspaceRepositoryPath(repository.root, path),
          token: repository.token,
          treesOnly: true,
        }),
        listMarkdownFilesAtGitSha({
          ...SOURCES_TREE_READ,
          prefix: SOURCES_FOLDER_PREFIX,
          url: repository.url,
          sha,
          token: repository.token,
          root: repository.root,
        }),
      ]),
  )
  if (file.kind === "missing") return null
  const sources = splitSourcesTree(sourcesTree)
  const unit = hydrateKnowledgeTree({
    workspaceId,
    workspaceUrl: repository.url,
    files: [
      { path, content: Buffer.from(file.bytes).toString("utf8") },
      ...sources.files.filter((source) => source.path !== path),
    ],
    sourceFiles: sources.sourceFiles,
    anyCase: true,
  }).units.find((parsed) => parsed.path === path)
  if (!unit) return null
  return {
    unit,
    times: {
      createdAt: document?.document.createdAt ?? null,
      updatedAt: document?.document.updatedAt ?? null,
      expiresAt: document?.document.expiresAt ?? null,
    },
    sha,
  }
}

/** A unit that a unit links to, or that links to it. */
export type UnitLink = {
  ref: string
  predicate: string
  kind: string | null
  title: string | null
}

/**
 * The units that the unit at `path` links to (`out`) and the units that
 * link to it (`in`), in the view of `head`. The relations come from
 * `readFrontier`, the read of `get_related`. Only a relation to an active
 * document of the view counts, and `FROM_SOURCE` does not count: the front
 * matter of the unit gives its sources. Each unit comes one time for each
 * direction, with its strongest relation. The newest unit comes first, and
 * each direction has at most `limit` units.
 */
export async function readPlaneUnitLinks(input: {
  orgId: string
  workspaceId: string
  head: KnowledgeHead
  path: string
  limit: number
}): Promise<{ out: UnitLink[]; in: UnitLink[] }> {
  const { orgId, workspaceId, head, path, limit } = input
  const docKey = servingIdForKnowledgePath(workspaceId, path)
  const relations = await knowledgeStore().readFrontier(
    scopeOf(orgId, workspaceId, head),
    [{ workspaceId, docKey }],
  )
  const strongest = {
    out: new Map<string, FrontierRelation>(),
    in: new Map<string, FrontierRelation>(),
  }
  for (const item of relations) {
    const { neighbor, relation, direction } = item
    if (neighbor.status !== "active" || neighbor.docKey === docKey) continue
    if (relation.predicate === FROM_SOURCE_PREDICATE) continue
    const seen = strongest[direction].get(neighbor.docKey)
    if (!seen || seen.relation.confidence < relation.confidence)
      strongest[direction].set(neighbor.docKey, item)
  }
  const time = ({ neighbor }: FrontierRelation) =>
    (neighbor.updatedAt ?? neighbor.createdAt ?? neighbor.observedAt).getTime()
  const links = (items: Map<string, FrontierRelation>) =>
    [...items.values()]
      .sort(
        (a, b) =>
          time(b) - time(a) || a.neighbor.path.localeCompare(b.neighbor.path),
      )
      .slice(0, limit)
      .map(({ neighbor, relation }) => ({
        ref: neighbor.path,
        predicate: relation.predicate,
        kind: neighbor.kind || null,
        title: neighbor.title || null,
      }))
  return { out: links(strongest.out), in: links(strongest.in) }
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
