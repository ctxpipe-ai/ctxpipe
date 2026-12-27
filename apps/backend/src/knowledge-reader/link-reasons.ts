import { fromMarkdown } from "mdast-util-from-markdown"

import {
  confluencePageDedupKey,
  extractUrls,
} from "../domain/codeIngestion/referenceResolver.js"
import {
  resolveHydrateLink,
  servingIdForKnowledgePath,
} from "../domain/workspaces/hydrate.js"
import { chunkSection } from "../domain/workspaces/knowledge-chunks.js"
import { confluencePageIdOfPath } from "../domain/workspaces/mirror-units.js"
import {
  labelRule,
  linkDestinations,
  type MarkdownNode,
  referenceKeysOfUrl,
  textReferences,
  textsOfKey,
} from "../knowledge-plane/reference-keys.js"
import {
  type KnowledgeReadScope,
  readErrorType,
  REFERENCE_TARGET_PREFIX,
} from "../knowledge-store/knowledge-store.js"
import { log } from "../observability/logger.js"
import type { LinkedItem } from "./linked-items.js"
import { knowledgeStore, queryWords } from "./plane-reader.js"

/*
 * The reason of a linked item (ADR-051 section 12): the sentence that makes
 * the link, from the record that states it. A title says what the item is,
 * and the reason says why to open it.
 */

/** A unit with the linked items that a result shows. */
export type LinkingUnit = {
  workspaceId: string
  docKey: string
  path: string
  title: string | null
  linked: readonly LinkedItem[]
}

/** The most characters of a reason. */
const REASON_CHARACTERS = 200

/** A private character on each side of a reference or a URL in a text. */
const EDGE = "\uE000"

/** A private character before each reference to the item. */
const HERE = "\uE001"

/**
 * The linked items of each of `units`, each with its reason when a text says
 * one. The reasons are an extra: a read that fails or takes more than 1 s
 * gives the items without them, and so does a parse of more than 150 ms.
 */
export async function withReasons(
  scope: KnowledgeReadScope,
  units: readonly LinkingUnit[],
): Promise<LinkedItem[][]> {
  const links = units.flatMap((unit) =>
    unit.linked.map((item) => {
      const [from, to] = item.statedByItem ? [item, unit] : [unit, item]
      return { workspaceId: unit.workspaceId, item, from, to }
    }),
  )
  if (links.length === 0) return units.map(() => [])
  let chunks: string[][] = []
  try {
    chunks = await knowledgeStore().readChunksWithText(
      scope,
      links.map(({ workspaceId, item, from, to }) => ({
        workspaceId,
        docKey: from.docKey,
        ordinal: item.statedIn,
        texts: item.targets.flatMap((target) =>
          target.startsWith(REFERENCE_TARGET_PREFIX)
            ? textsOfKey(
                target.slice(REFERENCE_TARGET_PREFIX.length),
                from.path,
              )
            : [to.path.slice(to.path.lastIndexOf("/") + 1)],
        ),
      })),
      AbortSignal.timeout(1_000),
    )
  } catch (error) {
    log.warn({
      step: "mcp.link_reasons_failed",
      errorType: readErrorType(error),
    })
  }
  // The parse blocks the process, so it has its own limit.
  const end = performance.now() + 150
  const items = links.map(({ workspaceId, item, from, to }, index) => {
    if (performance.now() > end) return item
    const targets = new Set(item.targets)
    const source = {
      path: from.path,
      isTarget: (reference: Reference) =>
        targetsOf(workspaceId, from.path, reference).some((target) =>
          targets.has(target),
        ),
    }
    const lines: string[] = []
    for (const text of chunks[index] ?? []) {
      if (performance.now() > end) break
      try {
        const tree = fromMarkdown(chunkSection(text, from.title))
        lines.push(
          ...linesOf(tree, {
            ...source,
            destinationOf: linkDestinations(tree),
          }),
        )
      } catch (error) {
        // Text that is nested too deep for the parser: it gives no sentence.
        log.warn({
          step: "mcp.link_reason_parse_failed",
          errorType: readErrorType(error),
        })
      }
    }
    const reason = bestReason(lines, to.title ?? "")
    return reason ? { ...item, reason } : item
  })
  let first = 0
  return units.map((unit) => items.slice(first, (first += unit.linked.length)))
}

/** A reference in a file: a key, or the destination of a link. */
type Reference = { key: string } | { destination: string }

/**
 * The targets that the relations of the file at `path` have for `reference`
 * (`knowledgeRows`).
 */
function targetsOf(
  workspaceId: string,
  path: string,
  reference: Reference,
): string[] {
  const ofKey = (key: string) => `${REFERENCE_TARGET_PREFIX}${key}`
  if ("key" in reference) return [ofKey(reference.key)]
  const { destination } = reference
  if (/^https?:/i.test(destination))
    return URL.canParse(destination)
      ? referenceKeysOfUrl(destination).map(ofKey)
      : []
  const target = resolveHydrateLink(
    path.split("/").slice(0, -1).join("/"),
    destination,
  )
  const page = confluencePageIdOfPath(target)
  return [
    servingIdForKnowledgePath(workspaceId, target),
    ...(page ? [ofKey(confluencePageDedupKey(page))] : []),
  ]
}

/** The text of a file that states the links, for its lines. */
type Source = {
  path: string
  isTarget: (reference: Reference) => boolean
  destinationOf: (node: MarkdownNode) => string | undefined
}

/**
 * The lines of the paragraphs and the headings of a Markdown text, with no
 * code block, image and HTML. {@link EDGE} is around each reference and URL,
 * and {@link HERE} is before each one that names the item. A line of 50
 * characters or more that does not end a sentence is wrapped text, so it
 * goes on in the next line. Only the lines that name the item come.
 */
function linesOf(node: MarkdownNode, source: Source): string[] {
  if (node.type !== "paragraph" && node.type !== "heading")
    return (node.children ?? []).flatMap((child) => linesOf(child, source))
  const lines: string[] = []
  let open = false
  for (const raw of inlineText(node, source).split("\n")) {
    const line = raw.replace(/\s+/g, " ").trim()
    if (open) lines[lines.length - 1] += ` ${line}`
    else lines.push(line)
    open = line.length >= 50 && !/[.!?:]$/.test(line)
  }
  return lines.filter((line) => line.includes(HERE))
}

/**
 * The text of an inline node. In the label of a link, `namesItem` says which
 * references name an item.
 */
function inlineText(
  node: MarkdownNode,
  source: Source,
  namesItem = (_reference: string) => true,
): string {
  const mark = (text: string, references: Reference[]) =>
    `${references.some(source.isTarget) && namesItem(text) ? HERE : ""}${EDGE}${text}${EDGE}`
  switch (node.type) {
    case "text":
      return markReferences(String(node.value ?? ""), source.path, mark)
    case "inlineCode":
      return `\`${withoutMarks(String(node.value ?? ""))}\``
    case "break":
      return "\n"
    case "image":
    case "imageReference":
    case "html":
      return ""
  }
  const destination = source.destinationOf(node)
  const namesInside =
    destination === undefined ? namesItem : labelRule(source.path, destination)
  const text = (node.children ?? [])
    .map((child) => inlineText(child, source, namesInside))
    .join("")
  return destination !== undefined && source.isTarget({ destination })
    ? `${HERE}${text}`
    : text
}

const withoutMarks = (text: string) =>
  text.replaceAll(HERE, "").replaceAll(EDGE, "")

/**
 * `raw` with `mark` on each URL and each reference. A URL is short:
 * `owner/repo#12` for a GitHub item, else its host.
 */
function markReferences(
  raw: string,
  path: string,
  mark: (text: string, references: Reference[]) => string,
): string {
  // The longest URL goes first, so that no URL leaves the tail of a longer
  // one.
  const withUrls = extractUrls(raw)
    .sort((a, b) => b.length - a.length)
    .reduce((text, url) => {
      if (!URL.canParse(url)) return text
      const github = referenceKeysOfUrl(url)
        .map((key) => /^ghn:(.*)$/.exec(key)?.[1])
        .find(Boolean)
      return text.replaceAll(url, () =>
        mark(github ?? new URL(url).host, [{ destination: url }]),
      )
    }, withoutMarks(raw))
  // Each second part is a URL.
  return withUrls
    .split(EDGE)
    .map((part, index) => {
      if (index % 2) return `${EDGE}${part}${EDGE}`
      let text = ""
      let end = 0
      for (const { index: at, text: name, key } of textReferences(part, path)) {
        // `GH-12` is also a Linear identifier.
        if (at < end) continue
        text += part.slice(end, at) + mark(name, [{ key }])
        end = at + name.length
      }
      return text + part.slice(end)
    })
    .join("")
}

/**
 * The sentence of `lines` that says the most about the item, else null: the
 * most words that are not in the title of the item, not in a reference, and
 * not one of the words that only make a link. Thus `Fixes #12` and a list of
 * references say nothing. The next sentence comes too when both fit.
 */
function bestReason(lines: readonly string[], title: string): string | null {
  if (lines.length === 0) return null
  const known = new Set([
    // A title has no limit of its own.
    ...queryWords(title.slice(0, 1_000)),
    ..."address addresses also close closed closes cc fix fixed fixes issue part pr pull ref refs related request resolve resolved resolves see".split(
      " ",
    ),
  ])
  let best: string | null = null
  let most = 0
  for (const line of lines) {
    const sentences = Array.from(
      new Intl.Segmenter("en", { granularity: "sentence" }).segment(line),
      ({ segment }) => segment.trim(),
    )
    for (const [index, sentence] of sentences.entries()) {
      if (!sentence.includes(HERE)) continue
      const says = queryWords(
        sentence
          .split(EDGE)
          .filter((_, part) => part % 2 === 0)
          .join(" "),
      ).filter((word) => !known.has(word)).length
      if (says <= most) continue
      const both = withoutMarks(
        `${sentence} ${sentences[index + 1] ?? ""}`,
      ).trim()
      best = both.length <= REASON_CHARACTERS ? both : cutAround(sentence)
      most = says
    }
  }
  return best
}

/**
 * `sentence` with no marks, cut between words to {@link REASON_CHARACTERS}
 * around its first reference to the item.
 */
function cutAround(sentence: string): string {
  const at = sentence.replaceAll(EDGE, "").indexOf(HERE)
  const text = withoutMarks(sentence)
  if (text.length <= REASON_CHARACTERS) return text
  const room = REASON_CHARACTERS - 2
  const start = Math.max(
    0,
    Math.min(at - Math.floor(room / 2), text.length - room),
  )
  const end = start + room
  // Each cut drops the part of a word at its side.
  let kept = text.slice(start, end)
  if (start > 0) kept = `…${kept.replace(/^\S{0,40}\s/, "")}`
  if (end < text.length) kept = `${kept.replace(/\s\S{0,40}$/, "")}…`
  return kept
}
