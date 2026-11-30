import { connectorMirrorRoot } from "../domain/codeIngestion/connectorMirrorPaths.js"
import {
  normalizeValidityBound,
  takesIntroducingTime,
} from "../domain/workspaces/hydrate-phases.js"
import {
  type HydrateUnit,
  markdownLinks,
  resolveHydrateLink,
  servingIdForKnowledgePath,
  unitRelations,
} from "../domain/workspaces/hydrate.js"
import { knowledgeChunkRows } from "../domain/workspaces/knowledge-chunks.js"
import { imageContentType } from "../domain/workspaces/raw-file.js"
import { workspaceGraphNodes } from "../domain/workspaces/workspace-graph.js"
import {
  type DocumentRows,
  type FileRelation,
  type KnowledgeChunk,
  REFERENCE_TARGET_PREFIX,
} from "../knowledge-store/knowledge-store.js"
import type { FileReferences } from "./reference-keys.js"

/** The rows of one document before the embedding step adds the vectors. */
export type UnembeddedDocumentRows = Omit<DocumentRows, "chunks"> & {
  chunks: Omit<KnowledgeChunk, "embedding">[]
}

/**
 * Map one parsed Workspace file to its knowledge rows (ADR-066 decision 3):
 * the `active` document of the file, with its chunks and its outgoing
 * relations. The function writes nothing, and the same input gives the same
 * rows in the same order. The rows hold no org and no Workspace:
 * `KnowledgeStore` sets them (decision 9).
 *
 * A relation does not need a target row. Its target is the document key of
 * the resolved path, and the read resolves it (ADR-066 decision 5). Each
 * shown image has an `EMBEDS_IMAGE` relation to the key of its path. The
 * image document comes from the image file (`imageRows`). A link or a claim
 * that names a reference key targets the key (`ref:<key>`), and the
 * document states its own keys (`refKeys`).
 *
 * The rows depend only on the unit and its references, so all branches can
 * share them (ADR-071 decision 2). Give a unit and its references from
 * `parseKnowledgeFile`, which parses one file alone (CTX-1400). The document
 * holds the times that the file states (`documentTimes`, CTX-1710). The Git
 * times of the path depend on the branch, so they are not in the rows: the
 * tree row adds them (`withGitTimes`). A claim whose own `valid_from` is
 * empty or a Git SHA takes the `createdAt` of the tree row, as in the old
 * stack (`effectiveValidFrom`): its relation has `validFromIntroduced`. A
 * validity bound that is not a time becomes null.
 */
export function knowledgeRows(input: {
  workspaceId: string
  unit: HydrateUnit
  /**
   * The Workspace path of a blob URL of the Workspace repository
   * (`workspaceBlobPath`), so that an image or a link with such a URL has a
   * target. Without it, a URL has no target.
   */
  blobPath?: (url: string) => string | null
  /** The reference keys of the file (`parseKnowledgeFile`). */
  references: FileReferences
  observedAt: Date
}): UnembeddedDocumentRows {
  const { workspaceId, unit, observedAt } = input
  const dir = unit.path.split("/").slice(0, -1).join("/")
  const keyOf = (path: string) => servingIdForKnowledgePath(workspaceId, path)
  /**
   * A Markdown link destination without its optional title. A destination in
   * angle brackets can hold spaces.
   */
  const withoutTitle = (href: string) => {
    const trimmed = href.trim()
    return (
      (trimmed.startsWith("<")
        ? /^<([^>]*)>/.exec(trimmed)?.[1]
        : trimmed.split(/\s+/)[0]) ?? ""
    )
  }
  const targetOf = (href: string) => {
    const destination = withoutTitle(href)
    return /^https?:/i.test(destination)
      ? (input.blobPath?.(destination) ?? "")
      : resolveHydrateLink(dir, destination)
  }
  const node = workspaceGraphNodes([unit])[0]
  if (!node) throw new Error(`No graph node for ${unit.path}`)
  const title = unit.title ?? node.name ?? ""

  // The rows hold no chunk hash, so the embedding model is not an input here.
  const chunks = knowledgeChunkRows([unit], "").map(
    ({ ordinal, text, startLine, endLine }) => ({
      ordinal,
      text,
      startLine,
      endLine,
    }),
  )
  // A file with no body text (only front matter) gets one chunk with its
  // title, so that each relation has a chunk that states it. Its lines are
  // the first line of the file, where the front matter starts.
  if (!chunks.length)
    chunks.push({ ordinal: 0, text: title, startLine: 1, endLine: 1 })
  // The link definitions of the body (`[label]: path "title"`), for a
  // reference-style image (`![alt][label]`, `![label][]` or `![label]`).
  const definitions = new Map(
    Array.from(
      withoutFencedCode(unit.body).matchAll(
        /^ {0,3}\[([^\]]+)\]:[ \t]*(<[^>]*>|\S+)/gm,
      ),
      (match) => [match[1]?.toLowerCase() ?? "", match[2] ?? ""] as const,
    ),
  )
  /**
   * The image references of a text, with their alt texts: inline and
   * reference-style images, outside fenced code.
   */
  const imagesOf = (raw: string) => {
    const text = withoutFencedCode(raw)
    return [
      ...Array.from(text.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g), (m) => ({
        alt: m[1] ?? "",
        href: m[2],
      })),
      ...Array.from(
        text.matchAll(/!\[([^\]]*)\](?:\[([^\]]*)\]|(?![([]))/g),
        (m) => ({
          alt: m[1] ?? "",
          href: definitions.get((m[2] || m[1] || "").toLowerCase()),
        }),
      ),
    ].flatMap(({ alt, href }) => {
      const target = href ? targetOf(href) : ""
      return target && imageContentType(target)
        ? [{ target, alt: alt.replace(/\s+/g, " ").trim() }]
        : []
    })
  }
  const chunkImages = chunks.map((chunk) => imagesOf(chunk.text))
  const chunkLinks = chunks.map((chunk, index) => [
    ...markdownLinks(chunk.text).map(targetOf),
    ...(chunkImages[index] ?? []).map((image) => image.target),
  ])
  // A claim is in the front matter, so no chunk states it, and a mirror
  // reference link is in no Markdown link of the body. Such a relation takes
  // the first chunk that links to its target, else the first chunk.
  const chunkOf = (target: string) =>
    Math.max(
      0,
      chunkLinks.findIndex((targets) => targets.includes(target)),
    )

  // Each shown image with each of its alt texts, outside fenced code of the
  // whole body.
  const imageKey = (image: { target: string; alt: string }) =>
    JSON.stringify([image.target, image.alt])
  const images = new Map(
    imagesOf(unit.body).map((image) => [imageKey(image), image]),
  )
  const shown = new Set([...images.values()].map(({ target }) => target))

  // The target is a Workspace path. A reference key target comes below.
  const relation = (
    target: string,
    row: Pick<FileRelation, "predicate" | "confidence" | "source"> &
      Partial<
        Pick<
          FileRelation,
          "validFrom" | "validFromIntroduced" | "validTo" | "altText"
        >
      >,
  ): FileRelation => ({
    srcChunk: chunkOf(target),
    dstDoc: keyOf(target),
    validFrom: null,
    validFromIntroduced: false,
    validTo: null,
    altText: "",
    observedAt,
    ...row,
  })
  // The target of a body link with a title keeps the title, so the link
  // relations use the path without it. An image gets its own relation below,
  // not a second `LINKS_TO`.
  const linked = new Set<string>()
  const relations = unitRelations(unit).flatMap((entry) => {
    const target =
      entry.from === "claim" ? entry.target : withoutTitle(entry.target)
    if (entry.from === "link") {
      if (shown.has(target) || linked.has(target)) return []
      linked.add(target)
    }
    // A claim with no time of its own takes the time of the commit that
    // introduced the file, as in the old stack (`effectiveValidFrom`).
    const introduced =
      entry.from === "claim" && takesIntroducingTime(entry.validFrom)
    return [
      relation(target, {
        predicate: entry.predicate,
        confidence: entry.confidence,
        validFrom: introduced
          ? null
          : dateOrNull(normalizeValidityBound(entry.validFrom)),
        validFromIntroduced: introduced,
        validTo: dateOrNull(normalizeValidityBound(entry.validTo)),
        source: entry.source ?? "",
      }),
    ]
  })

  // One relation for each image and alt text in each chunk that shows it.
  // Two references with the same alt text in one chunk give one relation. A
  // reference that no chunk has takes the first chunk that links to the
  // image.
  const imageRelation = (
    image: { target: string; alt: string },
    srcChunk: number,
  ) => ({
    ...relation(image.target, {
      predicate: "EMBEDS_IMAGE",
      confidence: 1,
      source: "git",
      altText: image.alt,
    }),
    srcChunk,
  })
  const placed = new Set<string>()
  chunkImages.forEach((list, index) => {
    for (const key of new Set(list.map(imageKey))) {
      const image = images.get(key)
      if (!image) continue
      placed.add(key)
      relations.push(imageRelation(image, index))
    }
  })
  for (const [key, image] of images)
    if (!placed.has(key))
      relations.push(imageRelation(image, chunkOf(image.target)))

  for (const link of input.references.links)
    relations.push({
      srcChunk: Math.max(
        0,
        link.text
          ? chunks.findIndex((chunk) => chunk.text.includes(link.text))
          : 0,
      ),
      predicate: link.predicate,
      dstDoc: `${REFERENCE_TARGET_PREFIX}${link.key}`,
      confidence: link.confidence,
      validFrom: dateOrNull(normalizeValidityBound(link.validFrom)),
      validFromIntroduced: false,
      validTo: null,
      altText: "",
      observedAt,
      // A `CHANGED` claim comes from the GitHub pull request mirror.
      source: link.predicate === "CHANGED" ? "github" : "git",
    })

  return {
    refKeys: input.references.keys,
    document: {
      ...documentDefaults(observedAt),
      docKey: unit.servingId,
      kind: node.kind,
      title,
      path: unit.path,
      sourceType: sourceTypeOf(unit),
      summary: node.summary ?? "",
      // The times that the file states (CTX-1710). The tree row adds the
      // Git times of the path on its branch.
      createdAt: dateOrNull(unit.sourceTimes?.createdAt ?? null),
      updatedAt: dateOrNull(unit.sourceTimes?.updatedAt ?? null),
      expiresAt: dateOrNull(unit.sourceTimes?.expiresAt ?? null),
    },
    chunks,
    relations,
  }
}

/**
 * The rows of a file that is not a knowledge file: a document (PDF, DOCX,
 * PPTX, XLSX, HTML) or an image (CTX-1433). `text` is the text of the
 * converter, or of the vision model for an image (ADR-066 decision 6). The
 * text gets the chunks of a knowledge file, with the file name as the
 * title. The document states no relation: the alt text of an image belongs
 * to the file that shows it (ADR-066 decision 5).
 */
export function fileRows(input: {
  workspaceId: string
  path: string
  kind: "document" | "image"
  mime: string
  text: string
  /** A note on the text, for example the PDF pages with no text layer. */
  summary?: string
  observedAt: Date
}): UnembeddedDocumentRows {
  const { path, observedAt } = input
  const docKey = servingIdForKnowledgePath(input.workspaceId, path)
  const title = path.slice(path.lastIndexOf("/") + 1)
  // The rows hold no chunk hash, so the embedding model is not an input here.
  const chunks = knowledgeChunkRows(
    [{ servingId: docKey, body: input.text, title }],
    "",
  ).map(({ ordinal, text, startLine, endLine }) => ({
    ordinal,
    text,
    startLine,
    endLine,
  }))
  if (!chunks.length)
    chunks.push({ ordinal: 0, text: title, startLine: 1, endLine: 1 })
  return {
    document: {
      ...documentDefaults(observedAt),
      docKey,
      kind: input.kind,
      title,
      path,
      sourceType: sourceTypeOf({ path }),
      mime: input.mime,
      summary: input.summary ?? "",
    },
    chunks,
    relations: [],
  }
}

/** The source types of a document (`source_type`). */
export const SOURCE_TYPES = [
  "adr",
  "merged-pr",
  "docs",
  "issue",
  "open-pr",
  "closed-pr",
  "chat",
  "other",
] as const

/**
 * The source type of a file (`source_type`). It comes from the file alone:
 * its path, its document kind, and the state of its front matter, which the
 * pull request mirror converter writes. A pull request that was closed
 * without a merge is `closed-pr`. The connector folder
 * stays in the path. `get_related` shows the type of each result, and Jev
 * reads it with each candidate. No code ranks by it (ADR-068 decision 4).
 */
function sourceTypeOf(file: {
  path: string
  kind?: string | null
  state?: string | null
}): (typeof SOURCE_TYPES)[number] {
  const [, folder] = file.path.split("/")
  switch (connectorMirrorRoot(file.path)) {
    case null: {
      const name = file.path.slice(file.path.lastIndexOf("/") + 1)
      return file.kind?.toLowerCase() === "decision" || /^adr-\d/i.test(name)
        ? "adr"
        : "docs"
    }
    case "notion":
    case "confluence":
      return "docs"
    case "github":
      if (folder === "pulls")
        return file.state === "merged"
          ? "merged-pr"
          : file.state === "closed"
            ? "closed-pr"
            : "open-pr"
      return folder === "issues" ? "issue" : "other"
    case "linear":
    case "plain":
    case "pagerduty":
      return "issue"
    case "slack":
      return "chat"
    default:
      return "other"
  }
}

function documentDefaults(observedAt: Date) {
  return {
    source: "",
    summary: "",
    mime: "",
    createdAt: null,
    updatedAt: null,
    expiresAt: null,
    observedAt,
  }
}

/** The text with each line of a fenced code block made empty. */
function withoutFencedCode(text: string): string {
  let fence: string | null = null
  return text
    .split("\n")
    .map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
      if (fence) {
        if (
          marker !== undefined &&
          marker[0] === fence[0] &&
          marker.length >= fence.length &&
          line.trim() === marker
        )
          fence = null
        return ""
      }
      if (marker) fence = marker
      return marker ? "" : line
    })
    .join("\n")
}

function dateOrNull(iso: string | null): Date | null {
  return iso === null ? null : new Date(iso)
}
