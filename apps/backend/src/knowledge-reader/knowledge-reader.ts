import { chunkSection } from "../domain/workspaces/knowledge-chunks.js"
import type { RelatedInput } from "../domain/workspaces/related-results.js"
import { planeModelsReachable } from "../knowledge-plane/model-settings.js"
import type { ChunkLines } from "../knowledge-store/knowledge-store.js"
import { McpToolError } from "../mcp/framework/tool-errors.js"
import type { CallOrg } from "../mcp/framework/tool-org.js"
import {
  type KnowledgeHead,
  knowledgeRunFailed,
  readyKnowledgeHeads,
} from "../models/knowledge-state.js"
import type { LinkedItem } from "./linked-items.js"

/*
 * The requests and results of the knowledge plane reads, and the heads that
 * the plane serves. The tools (`search_knowledge`, `follow_links`, the chat
 * search and graph tools) and the graph route read knowledge with
 * `planeKnowledgeReader` over these heads.
 */

/** The search of `search_knowledge` and of the chat search tool. */
export type SearchRequest = {
  orgId: string
  /** Workspaces of `orgId` to search. */
  workspaceIds: readonly string[]
  query: string
  kinds?: readonly string[]
  /** Literal path prefix (no pattern characters). */
  pathPrefix?: string
  /** Connector mirror roots, or `authored`. */
  sources?: readonly string[]
  updatedAfter?: Date
  /** Default 10, at most 50. */
  limit?: number
  /**
   * With a short best chunk, the hit also has the first chunk of its unit.
   * Only a caller that shows the passages needs this read.
   */
  openings?: true
}

/**
 * True when the text of the best chunk is short (a comment): it does not say
 * what its unit is about.
 */
export const needsOpening = (best: ChunkLines, title: string | null) =>
  chunkSection(best.text, title).length < 600

/** One unit that the search found. */
export type KnowledgeHit = {
  workspaceId: string
  unitId: string
  path: string
  kind: string | null
  title: string | null
  source: string
  /**
   * The times of the unit (CTX-1710): when it began and when it last
   * changed in its source, and the author's hint that it is stale after a
   * time. Null: unknown or not set.
   */
  createdAt: Date | null
  updatedAt: Date | null
  expiresAt: Date | null
  /**
   * The chunk that matches best, then the first chunk of the unit when the
   * request asks for `openings` and the best one is short, then the other
   * chunks that Jev read.
   */
  passages: [ChunkLines, ...ChunkLines[]]
  /** All chunks of the unit. Null: not known. */
  chunkCount: number | null
  /** The claims of the unit. Front matter can hold facts that no chunk states. */
  claims: Array<{ predicate: string | null; to: string }>
  /** The linked items of the unit, best first (ADR-051 section 12). */
  linked: LinkedItem[]
  score: number
}

export type SearchResult = {
  /** Best first. */
  hits: KnowledgeHit[]
  /**
   * `judge_unavailable`: Jev did not judge the hits, so they are in the
   * search order (ADR-068 "Open", the PoC choice of CTX-1406).
   * `total_timeout`: the time budget ended before the search ended.
   */
  partialReason?: "judge_unavailable" | "total_timeout"
}

/** One `follow_links` call on one Workspace. */
export type RelatedRequest = {
  org: CallOrg
  workspace: { id: string; slug: string }
  input: RelatedInput
}

/** A bounded walk from seed documents (the chat graph tools). */
export type ExpandRequest = {
  orgId: string
  workspaceId: string
  params: GraphExpandParams
}

export type GraphExpandParams = {
  seeds: string[]
  /** The layers of relations after the seeds. */
  maxDepth?: number
  /** The most relations of each document, highest confidence first. */
  maxFanOut?: number
}

export type ExpandedNode = {
  id: string
  kind: string
  name: string | null
  summary: string | null
}

export type ExpandedEdge = {
  sourceId: string
  targetId: string
  predicate: string
  confidence: number
  validFrom: string | null
  validTo: string | null
  source: string | null
}

export type GraphExpansion = {
  nodes: ExpandedNode[]
  edges: ExpandedEdge[]
}

/**
 * The head that the plane serves for each of `workspaceIds` of `orgId`, on
 * `branch` (ADR-071 decision 6; absent: the default branch): the SHA and the
 * tree version of the branch. The plane serves a Workspace when a knowledge
 * run applied a commit of the branch in full. Each actor that can read the
 * Workspace can read each of its branches, also the session branch of a
 * conversation. A Workspace that the plane does not serve yet gives
 * `workspace_not_ready` on the default branch, and `invalid_argument` on a
 * named branch.
 */
export async function servedKnowledgeHeads(
  orgId: string,
  workspaceIds: readonly string[],
  branch?: string,
): Promise<ReadonlyMap<string, KnowledgeHead>> {
  const heads = await readyKnowledgeHeads(orgId, workspaceIds, branch)
  const missing = workspaceIds.filter((id) => !heads.has(id))
  if (missing.length === 0) return heads
  // A Workspace whose last projection run failed gives that failure, not a
  // time to wait (CTX-1777).
  if ((await knowledgeRunFailed(orgId, missing, branch)).length > 0)
    throw projectionFailed(branch)
  throw branch === undefined ? notReady() : unknownBranch(branch)
}

/** The head of one Workspace, as `servedKnowledgeHeads` gives it. */
export async function servedKnowledgeHead(
  orgId: string,
  workspaceId: string,
  branch?: string,
): Promise<KnowledgeHead> {
  const heads = await servedKnowledgeHeads(orgId, [workspaceId], branch)
  const head = heads.get(workspaceId)
  if (!head) throw notReady()
  return head
}

/**
 * The head of the first branch of `branches` that the plane serves for the
 * Workspace, else the head of the default branch (ADR-071, the chat branch
 * selector). A conversation reads its session branch, then its base branch:
 * a session branch has a projection only after a push of it. `branch` names
 * the branch of the head; absent: the default branch.
 */
export async function firstServedKnowledgeBranch(
  orgId: string,
  workspaceId: string,
  branches: readonly string[],
): Promise<{ head: KnowledgeHead; branch?: string }> {
  for (const branch of branches) {
    const head = (await readyKnowledgeHeads(orgId, [workspaceId], branch)).get(
      workspaceId,
    )
    if (head) return { head, branch }
  }
  return { head: await servedKnowledgeHead(orgId, workspaceId) }
}

/** True for the error of a Workspace that the plane does not serve yet. */
export function isKnowledgeNotReady(error: unknown): boolean {
  return error instanceof McpToolError && error.code === "workspace_not_ready"
}

/**
 * The error for a Workspace with no projection of its default branch yet.
 * When the model settings cannot serve the plane, no projection writes, so
 * the error gives that cause and not a time to wait.
 */
const notReady = () =>
  new McpToolError(
    "workspace_not_ready",
    planeModelsReachable()
      ? "The knowledge of the Workspace is still building. Try again in a few minutes."
      : "The knowledge of this install cannot build: its model settings cannot serve the knowledge plane (see the worker log knowledge_plane.model_settings). The operator of the install must change the model settings.",
  )

/**
 * The error for a Workspace whose last projection run of `branch` (absent:
 * the default branch) failed (CTX-1777). The worker logs the error of each
 * failed attempt.
 */
const projectionFailed = (branch: string | undefined) =>
  new McpToolError(
    "workspace_not_ready",
    `The knowledge projection of ${branch === undefined ? "the default branch" : `the branch ${branch}`} failed, so it has no knowledge projection yet. The worker log has the error (knowledge-projection.step.project-knowledge-plane.attempt_failed). The projection runs again on its retry, after a new commit on the branch, or after the next hydrate of the Workspace.`,
  )

/** The error for a branch with no projection. */
const unknownBranch = (branch: string) =>
  new McpToolError(
    "invalid_argument",
    `The branch ${branch} has no knowledge projection. A branch is projected after a commit on it; check the name, or omit branch to read the default branch.`,
  )
