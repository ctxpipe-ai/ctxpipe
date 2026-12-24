import {
  FROM_SOURCE_PREDICATE,
  kindKey,
} from "../domain/workspaces/graph-relevance.js"
import {
  documentId,
  type FrontierRelation,
} from "../knowledge-store/knowledge-store.js"

/*
 * The linked items of a unit (ADR-051 section 12, CTX-1907): the units that
 * it links to and that link to it, as refs with a title and a relation. A
 * search hit and a read unit list them, so the agent can follow the trail
 * with no other tool.
 */

/** One unit that a unit links to, or that links to it. */
export type LinkedItem = {
  docKey: string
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
  /** Relevance to the query of a search, higher first. 0 in a read. */
  relevance: number
  /** True when the item states the link, false when the unit states it. */
  statedByItem: boolean
  /** How the file that states the link names the other one (`targets` of the relation). */
  targets: string[]
  /** The chunk of that file that states the link. */
  statedIn: number
  /**
   * The state of a GitHub item. `not merged`: a pull request that is open, or
   * closed without a merge. The relations do not say which one, and they do
   * not have the state of an issue: a caller that knows it sets it.
   */
  state?: "merged" | "not merged" | "open" | "closed"
  /** The sentence that makes the link (`withReasons`). */
  reason?: string
}

/** The key of a path in a Workspace, for a set or a map. */
export const pathKey = (workspaceId: string, path: string) =>
  JSON.stringify([workspaceId, path])

/**
 * The linked items of each frontier document (key: `documentId`), from the
 * relations of `readFrontier` with direction `links`, in no order. One item
 * for each neighbor: the relation of the lowest group, then of the highest
 * confidence. A mention of a name (a symbol or a person), an image, the
 * source of a unit and a label give no item. `kindOf` gives the kind of a
 * frontier document (key: `documentId`).
 */
export function linkedItemsByDocument(
  relations: readonly FrontierRelation[],
  kindOf: (key: string) => string | null | undefined,
): Map<string, LinkedItem[]> {
  const notLinked = new Set([
    "MENTIONS",
    "EMBEDS_IMAGE",
    FROM_SOURCE_PREDICATE,
    "HAS_LABEL",
  ])
  const byDocument = new Map<string, Map<string, LinkedItem>>()
  for (const link of relations) {
    const { direction, workspaceId, relation, neighbor } = link
    if (notLinked.has(relation.predicate)) continue
    if (neighbor.status !== "active" || !neighbor.path) continue
    const own = direction === "out" ? relation.srcDoc : relation.dstDoc
    if (neighbor.docKey === own) continue
    const key = documentId({ workspaceId, docKey: own })
    const item = linkedItem(link, kindOf(key))
    const items = byDocument.get(key) ?? new Map<string, LinkedItem>()
    const seen = items.get(neighbor.docKey)
    if (
      !seen ||
      item.group < seen.group ||
      (item.group === seen.group && item.confidence > seen.confidence)
    )
      items.set(neighbor.docKey, item)
    // A file can name another one by its path and by a key.
    if (seen && seen.statedByItem === item.statedByItem)
      seen.targets = item.targets = [
        ...new Set([...seen.targets, ...item.targets]),
      ]
    byDocument.set(key, items)
  }
  return new Map(
    [...byDocument].map(([key, items]) => [key, [...items.values()]]),
  )
}

function linkedItem(
  { direction, relation, neighbor, targets }: FrontierRelation,
  ownKind: string | null | undefined,
): LinkedItem {
  const base = {
    docKey: neighbor.docKey,
    path: neighbor.path,
    title: neighbor.title || null,
    confidence: relation.confidence,
    relevance: 0,
    statedByItem: direction === "in",
    targets: [...targets],
    statedIn: relation.srcChunk,
    // The source type of a pull request that did not merge is `open-pr`,
    // also after its close.
    ...(neighbor.sourceType === "merged-pr"
      ? { state: "merged" as const }
      : neighbor.sourceType === "open-pr"
        ? { state: "not merged" as const }
        : {}),
  }
  if (relation.predicate !== "LINKS_TO")
    // A read takes only the `LINKS_TO` in-relations, so this is an
    // out-relation.
    return {
      ...base,
      group: 2,
      relation: relation.predicate.toLowerCase().replaceAll("_", " "),
    }
  // Hydrate gives a link of an issue to a pull request a start time only
  // when the pull request closed the issue (CTX-1516, CTX-1526). The issue
  // is the source of the link, and the pull request its target.
  const [issue, pull] =
    direction === "out" ? [ownKind, neighbor.kind] : [neighbor.kind, ownKind]
  const closing =
    relation.validFrom !== null &&
    relation.source === "git" &&
    kindKey(issue) === "issue" &&
    kindKey(pull) === "pullrequest"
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

/**
 * `items` in the order of ADR-051 section 12: by group; in a group, an item
 * that `shown` names (a hit of the same page) last, then by relevance, then
 * by confidence, then by path.
 */
export function orderLinkedItems(
  items: readonly LinkedItem[],
  shown: (item: LinkedItem) => boolean = () => false,
): LinkedItem[] {
  return items
    .map((item) => ({ item, shown: shown(item) }))
    .sort(
      (a, b) =>
        a.item.group - b.item.group ||
        Number(a.shown) - Number(b.shown) ||
        b.item.relevance - a.item.relevance ||
        b.item.confidence - a.item.confidence ||
        a.item.path.localeCompare(b.item.path),
    )
    .map(({ item }) => item)
}
