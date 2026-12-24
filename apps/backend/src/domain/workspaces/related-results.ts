import type { z } from "zod"

import { McpToolError } from "../../mcp/framework/tool-errors.js"
import type { followLinksInputShape } from "../../mcp/tools/follow-links.js"
import type { Reading } from "../../retrieval/jev/disagreement.js"

/*
 * The result types of `follow_links` (ADR-051 section 6). The knowledge plane
 * ranks the results (`plane-reader.ts`).
 */

/** The arguments of `follow_links`, after the tool parsed them. */
export type RelatedInput = z.infer<z.ZodObject<typeof followLinksInputShape>>

/** One result of `follow_links`, with its best path from a seed. */
export type RelatedResult = {
  ref: string
  title: string | null
  kind: string | null
  source: string
  /**
   * The source type of the document, one of `SOURCE_TYPES` of the knowledge
   * plane rows.
   */
  sourceType?: string
  /** The times of the result (CTX-1710), as ISO times. Null: unknown. */
  createdAt: string | null
  updatedAt: string | null
  expiresAt?: string
  summary?: string
  score: number
  depth: number
  path?: { from: string; to: string; predicate: string; weight: number }[]
}

/**
 * One claim between two top results (ADR-068 decision 4): a relation that
 * the store holds (`edge`), or a reading of the model (`reading`). Code
 * gives no verdict on a result: the calling agent reasons about the
 * claims.
 */
export type RelatedClaim =
  | {
      from: string
      to: string
      predicate: string
      by: "edge"
      source: string
      validFrom: string | null
      validTo: string | null
      confidence: number
    }
  | (Reading & { by: "reading" })

/** The ranking of one call, before paging. */
export type Ranking = {
  results: RelatedResult[]
  claims?: RelatedClaim[]
  explored: { nodes: number; edges: number }
  partial: boolean
  partialReason?: string
  cappedHubs: string[]
}

/** Results that one ranking keeps. A page takes at most 50 of them. */
export const RANKED_LIMIT = 100

/** A score or a weight of a result. */
export function round(value: number): number {
  return Number(value.toPrecision(3))
}

/** The error for seed refs that name no knowledge unit. */
export function unknownRefError(unknown: readonly string[]): McpToolError {
  return new McpToolError(
    "unknown_ref",
    `No knowledge unit for: ${unknown.join(", ")}. Use paths from search_knowledge or an earlier result.`,
  )
}
