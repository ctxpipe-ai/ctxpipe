import { connectorMirrorRoot } from "../domain/codeIngestion/connectorMirrorPaths.js"
import { resolveHydrateLink } from "../domain/workspaces/hydrate.js"
import { chunkSection } from "../domain/workspaces/knowledge-chunks.js"
import {
  confluencePageIdOfPath,
  githubBlobOf,
  mirrorUnitKeys,
} from "../domain/workspaces/mirror-units.js"
import { referenceKeysOfUrl } from "../knowledge-plane/reference-keys.js"
import {
  documentId,
  type KnowledgeReadScope,
} from "../knowledge-store/knowledge-store.js"
import { log } from "../observability/logger.js"
import type { LinkedItem } from "./linked-items.js"
import { knowledgeStore } from "./plane-reader.js"

/*
 * The reason of a linked item (ADR-051 section 12): the sentence that makes
 * the link, from the record that states it. A title says what the item is,
 * and the reason says why to open it.
 */

/** A unit with the linked items that a result shows. */
type LinkingUnit = {
  workspaceId: string
  docKey: string
  path: string
  title: string | null
  linked: readonly LinkedItem[]
}

/** The most characters of a reason. */
const REASON_CHARACTERS = 200

/** The mark of the place of a reference in a text: a private character. */
const HERE = "\uE000"

/**
 * The linked items of each of `units`, each with its reason when a text says
 * one. The reasons are an extra: a read that fails or takes more than 1 s
 * gives the items without them.
 */
export async function withReasons(
  scope: KnowledgeReadScope,
  units: readonly LinkingUnit[],
): Promise<LinkedItem[][]> {
  if (units.every((unit) => unit.linked.length === 0))
    return units.map(() => [])
  const links = units.map((unit) =>
    unit.linked.map((item) => {
      const own = { docKey: unit.docKey, path: unit.path, title: unit.title }
      const [from, to] = item.statedByItem ? [item, own] : [own, item]
      return {
        item,
        from: { workspaceId: unit.workspaceId, docKey: from.docKey },
        fromTitle: from.title,
        toTitle: to.title,
        reference: referenceTo(to.path, from.path),
      }
    }),
  )
  const chunksOf = new Map<string, string[]>()
  try {
    const chunks = await knowledgeStore().readChunksWithText(
      scope,
      links
        .flat()
        .flatMap(({ from, reference }) =>
          reference.texts.map((text) => ({ ...from, text })),
        ),
      AbortSignal.timeout(1_000),
    )
    for (const { text, ...document } of chunks) {
      const key = documentId(document)
      chunksOf.set(key, [...(chunksOf.get(key) ?? []), text])
    }
  } catch (error) {
    log.warn({
      step: "mcp.link_reasons_failed",
      message: error instanceof Error ? error.message : String(error),
    })
  }
  return links.map((ofUnit) =>
    ofUnit.map(({ item, from, fromTitle, toTitle, reference }) => {
      const reason = bestReason(
        (chunksOf.get(documentId(from)) ?? []).map((text) =>
          chunkSection(text, fromTitle),
        ),
        reference,
        toTitle ?? "",
      )
      return reason ? { ...item, reason } : item
    }),
  )
}

/** How a file names another file. */
type Reference = {
  /** A chunk with a reference has one of these texts. */
  texts: string[]
  /** True for a URL or a link destination that names the file. */
  isTarget: (destination: string) => boolean
  /** The references that are no link, for example `#12`. */
  bare: RegExp | null
}

/** How the file at `from` names the file at `to`: see `fileReferences`. */
function referenceTo(to: string, from: string): Reference {
  const github = /^github\/(issues|pulls)\/([^/]+\/[^/]+)\/(\d+)(?:--\d+)?\.md$/
  const folder = from.split("/").slice(0, -1).join("/")
  const reference = (
    attributes: Record<string, string>,
    texts: string[],
    bare: string | null = null,
  ): Reference => {
    const keys = mirrorUnitKeys(to, attributes, referenceKeysOfUrl)
    const page = confluencePageIdOfPath(to)
    return {
      texts,
      isTarget: (destination) => {
        if (/^https?:/i.test(destination))
          return (
            // The key of a Linear URL also names the Linear workspace.
            referenceKeysOfUrl(destination).some((key) =>
              keys.includes(key.replace(/@[^@]*$/, "")),
            ) || Boolean(workspacePathOf(destination)?.endsWith(to))
          )
        const path = resolveHydrateLink(folder, destination)
        return (
          path === to ||
          (page !== null && confluencePageIdOfPath(path) === page)
        )
      },
      bare: bare === null ? null : new RegExp(bare, "g"),
    }
  }
  const [, , repository = "", number = ""] = github.exec(to) ?? []
  if (number) {
    const name = repository.replaceAll(".", "\\.")
    // A bare `#12` names an item of the repository of its own file.
    const own =
      github.exec(from)?.[2]?.toLowerCase() === repository.toLowerCase()
    return reference(
      { url: `https://github.com/${repository}/issues/${number}` },
      [`#${number}`, `/${number}`, `GH-${number}`],
      `(?<![\\w&#./-])(?:${name})${own ? "?" : ""}#${number}(?!\\w)${own ? `|(?<![\\w-])GH-${number}(?![\\w-])` : ""}`,
    )
  }
  const file = to.slice(to.lastIndexOf("/") + 1)
  const texts = [file]
  // The mirror path of an item ends with its name and its id.
  const id = /.*--([^/]+?)(?:\/index)?\.md$/.exec(to)?.[1] ?? ""
  switch (connectorMirrorRoot(to)) {
    case "linear": {
      const identifier = /^([a-z][a-z0-9]*-\d+)--/i
        .exec(file)?.[1]
        ?.toUpperCase()
      return identifier
        ? reference(
            { identifier },
            [...texts, identifier],
            `\\b${identifier}\\b`,
          )
        : reference({}, texts)
    }
    case "notion":
      return reference({ notion_id: id }, [
        ...texts,
        ...(id ? [id, id.replaceAll("-", "")] : []),
      ])
    case "confluence":
      return reference({}, [...texts, ...(id ? [id] : [])])
    case "slack": {
      // `…/2026/01/1767225600.000100/thread.md`
      const time = /\/(\d+)\.(\d+)\/thread\.md$/.exec(to)
      return reference({}, time ? [`p${time[1]}${time[2]}`] : texts)
    }
    default:
      return reference({}, texts)
  }
}

/** The path that a GitHub URL of a file names, else null. */
function workspacePathOf(url: string): string | null {
  try {
    return githubBlobOf(url)?.path ?? null
  } catch {
    // A malformed escape in the URL: it names no path.
    return null
  }
}

/**
 * The sentence of `sections` that says the most about the item that
 * `reference` names, else null. A sentence with fewer than 4 words that are
 * not in the title of the item (`Fixes #12`, a list of references) says
 * nothing. The next sentence of the paragraph comes too when both fit.
 */
function bestReason(
  sections: readonly string[],
  reference: Reference,
  title: string,
): string | null {
  const wordsOf = (text: string) =>
    new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
  const known = wordsOf(title)
  const wordCount = (text: string) =>
    [...wordsOf(text.replaceAll(/\S*#\d+/g, " "))].filter(
      (word) => !known.has(word),
    ).length
  let best: string | null = null
  let most = 3
  for (const paragraph of sections.flatMap(paragraphsOf)) {
    const text = plainText(paragraph, reference)
    if (!text.includes(HERE)) continue
    const sentences = Array.from(
      new Intl.Segmenter("en", { granularity: "sentence" }).segment(text),
      ({ segment }) => segment.trim(),
    )
    for (const [index, sentence] of sentences.entries()) {
      if (!sentence.includes(HERE)) continue
      const reason = cutAround(sentence)
      const count = wordCount(reason)
      if (count <= most) continue
      // The next sentence often says what follows from the reference.
      const both = `${sentence} ${sentences[index + 1] ?? ""}`
        .replaceAll(HERE, "")
        .trim()
      best = both.length <= REASON_CHARACTERS ? both : reason
      most = count
    }
  }
  return best
}

/**
 * The paragraphs and list items of a Markdown section, each on one line, with
 * no fenced code. A line under 50 characters is not wrapped text, so it ends
 * its paragraph.
 */
function paragraphsOf(section: string): string[] {
  const paragraphs: string[] = []
  let open = false
  let fence = false
  for (const raw of section.split(/\r?\n/)) {
    const line = raw.trim()
    if (/^(?:```|~~~)/.test(line)) {
      fence = !fence
      open = false
      continue
    }
    if (fence || !line) {
      open = false
      continue
    }
    if (open && !/^(?:[-*+>|]|#{1,6}|\d+[.)])\s/.test(line))
      paragraphs[paragraphs.length - 1] += ` ${line}`
    else paragraphs.push(line)
    open = line.length >= 50 && !/[.!?:]$/.test(line)
  }
  return paragraphs
}

/**
 * The text of a paragraph with no Markdown links, images, HTML and marks of a
 * list, a quote or a heading. {@link HERE} is before each reference. A URL
 * is short: `owner/repo#12` for a GitHub item, else its host.
 */
function plainText(paragraph: string, { isTarget, bare }: Reference): string {
  const here = (destination: string) => (isTarget(destination) ? HERE : "")
  const text = paragraph
    .replace(/^(?:(?:[-*+>]|#{1,6}|\d+[.)])\s+)+(?:\[[ xX]\]\s+)?/, "")
    .replace(/!\[[^\]]*\]\([^)]*\)|<!--.*?(?:-->|$)/g, "")
    .replace(/<(https?:[^>\s]+)>/g, "$1")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(
      /\[((?:[^[\]]|\[[^\]]*\])*)\]\(\s*<?([^)\s>]+)>?[^)]*\)/gi,
      (_, label: string, destination: string) => here(destination) + label,
    )
    .replace(/https?:\/\/[^\s<>()[\]"'`]+/g, (match) => {
      const url = match.replace(/[.,;:!?]+$/, "")
      const item =
        /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+)/i.exec(
          url,
        )
      const short = item
        ? `${item[1]}#${item[2]}`
        : URL.canParse(url)
          ? new URL(url).host
          : url
      return here(url) + short + match.slice(url.length)
    })
  return (bare ? text.replace(bare, (match) => HERE + match) : text)
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * `sentence` with no {@link HERE}, cut between words to
 * {@link REASON_CHARACTERS} around its first reference.
 */
function cutAround(sentence: string): string {
  const at = sentence.indexOf(HERE)
  const text = sentence.replaceAll(HERE, "")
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
