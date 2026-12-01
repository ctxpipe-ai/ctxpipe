import { FROM_SOURCE_PREDICATE } from "../domain/workspaces/graph-relevance.js"
import {
  documentId,
  type FrontierRelation,
} from "../knowledge-store/knowledge-store.js"

/*
 * The linked items of a unit (ADR-051 section 12, CTX-1907): the units that
 * it links to and that link to it, as refs with a title and a relation. A
 * search hit and a read unit list them, so the agent can follow the trail
 * with no other tool. A result never holds the text of a linked item.
 */

/** One unit that a unit links to, or that links to it. */
export type LinkedItem = {
  path: string
  title: string | null
  /** A short phrase: `closed by`, `links to`, `linked from`, `part of`, … */
  relation: string
  /**
   * 0: the closing pull request of an issue; 1: another `LINKS_TO`; 2:
   * another relation. A lower group comes first.
   */
  group: 0 | 1 | 2
  confidence: number
}

/**
 * Relations that give no linked item: a mention of a name (a symbol or a
 * person), an image, the source of a unit, and a label.
 */
const NOT_LINKED = new Set([
  "MENTIONS",
  "EMBEDS_IMAGE",
  FROM_SOURCE_PREDICATE,
  "HAS_LABEL",
])

/** The in-relations that the reads of linked items need. */
export const LINKED_IN_PREDICATES = ["LINKS_TO"] as const

/**
 * The linked items of each frontier document (key: `documentId`), from the
 * relations of `readFrontier`, in no order. One item for each neighbor: the
 * relation of the lowest group, then of the highest confidence.
 */
export function linkedItemsByDocument(
  relations: readonly FrontierRelation[],
): Map<string, LinkedItem[]> {
  const byDocument = new Map<string, Map<string, LinkedItem>>()
  for (const { direction, workspaceId, relation, neighbor } of relations) {
    if (NOT_LINKED.has(relation.predicate)) continue
    if (neighbor.status !== "active" || !neighbor.path) continue
    const own = direction === "out" ? relation.srcDoc : relation.dstDoc
    if (neighbor.docKey === own) continue
    const item = linkedItem(direction, relation, neighbor)
    const key = documentId({ workspaceId, docKey: own })
    const items = byDocument.get(key) ?? new Map<string, LinkedItem>()
    const seen = items.get(neighbor.docKey)
    if (
      !seen ||
      item.group < seen.group ||
      (item.group === seen.group && item.confidence > seen.confidence)
    )
      items.set(neighbor.docKey, item)
    byDocument.set(key, items)
  }
  return new Map(
    [...byDocument].map(([key, items]) => [key, [...items.values()]]),
  )
}

function linkedItem(
  direction: "out" | "in",
  relation: FrontierRelation["relation"],
  neighbor: FrontierRelation["neighbor"],
): LinkedItem {
  const base = {
    path: neighbor.path,
    title: neighbor.title || null,
    confidence: relation.confidence,
  }
  if (relation.predicate === "LINKS_TO") {
    // Hydrate gives a link a start time only for the pull request that
    // closed an issue (CTX-1516, CTX-1526).
    const closing = relation.validFrom !== null && relation.source === "git"
    if (closing)
      return {
        ...base,
        group: 0,
        relation: direction === "out" ? "closed by" : "closes",
      }
    return {
      ...base,
      group: 1,
      relation: direction === "out" ? "links to" : "linked from",
    }
  }
  const words = relation.predicate.toLowerCase().replaceAll("_", " ")
  return {
    ...base,
    group: 2,
    relation: direction === "out" ? words : `${words} (inverse)`,
  }
}

/**
 * `items` in the order of ADR-051 section 12: by group, then by `relevance`
 * (higher first), then by confidence, then by path.
 */
export function orderLinkedItems(
  items: readonly LinkedItem[],
  relevance: (item: LinkedItem) => number = () => 0,
): LinkedItem[] {
  return items
    .map((item) => ({ item, relevance: relevance(item) }))
    .sort(
      (a, b) =>
        a.item.group - b.item.group ||
        b.relevance - a.relevance ||
        b.item.confidence - a.item.confidence ||
        a.item.path.localeCompare(b.item.path),
    )
    .map(({ item }) => item)
}
