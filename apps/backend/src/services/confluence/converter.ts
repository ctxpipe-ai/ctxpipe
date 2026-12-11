import { createHash } from "node:crypto"
import { posix as pathPosix } from "node:path"

import slugify from "@sindresorhus/slugify"

import {
  canonicalConnectorAssetUrl,
  isConnectorAssetCredentialUrl,
  sanitizeConnectorAssetName,
} from "../connectors/assets.js"
import { connectorPathSegment } from "../connectors/path-segment.js"

const MANAGED_ROOT = "confluence"

export type ConfluenceStorageMedia =
  | {
      kind: "attachment"
      filename: string
      asImage: boolean
      alt: string
    }
  | {
      kind: "external"
      url: string
      asImage: boolean
      alt: string
    }

type ConfluenceStorageMatchMedia =
  | ConfluenceStorageMedia
  | {
      kind: "link"
      url: string
      alt: string
    }
  | {
      /** A link to a Confluence page by its title (`<ri:page>`). */
      kind: "page"
      title: string
      spaceKey: string | undefined
      alt: string
    }

export type ConfluenceMediaResolution =
  | { status: "ok"; href: string }
  | {
      status: "stub"
      reason:
        | "asset_limit"
        | "entity_limit"
        | "download_failed"
        | "unsafe_url"
        | "invalid_url"
    }

const MEDIA_PLACEHOLDER_PREFIX = "@@CTXPIPE_MEDIA_"
const CODE_PLACEHOLDER_PREFIX = "@@CTXPIPE_CODE_"

export function confluencePageAssetPrefix(
  spaceKey: string,
  pageId: string,
): string {
  return `${MANAGED_ROOT}/${spaceKey}/_assets/${connectorPathSegment(pageId)}/`
}

export function confluencePageAssetPath(input: {
  spaceKey: string
  pageId: string
  sourceKey: string
  filename: string
}): string {
  return `${confluencePageAssetPrefix(input.spaceKey, input.pageId)}${connectorPathSegment(input.sourceKey)}--${sanitizeConnectorAssetName(input.filename)}`
}

export function relativeConfluenceAssetHref(
  markdownPath: string,
  assetPath: string,
): string {
  return pathPosix.relative(pathPosix.dirname(markdownPath), assetPath)
}

export function confluenceExternalSourceKey(url: string): string {
  return createHash("sha1")
    .update(canonicalConnectorAssetUrl(url, { stripGenericCredentials: true }))
    .digest("hex")
    .slice(0, 12)
}

function markdownLabel(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("]", "\\]")
    .replace(/[\r\n]+/g, " ")
}

function redactCredentialBearingBareUrls(value: string): string {
  return value.replace(/https?:\/\/[^\s<>"')\]]+/gi, (rawUrl) => {
    const trailing = rawUrl.match(/[.,;:!?]+$/)?.[0] ?? ""
    const url = rawUrl.slice(0, rawUrl.length - trailing.length)
    return isConnectorAssetCredentialUrl(url, {
      includeGenericCredentials: true,
    })
      ? `[private link omitted]${trailing}`
      : rawUrl
  })
}

function confluenceMediaStub(input: {
  label: string
  reason: Extract<ConfluenceMediaResolution, { status: "stub" }>["reason"]
}): string {
  const label = markdownLabel(input.label)
  switch (input.reason) {
    case "asset_limit":
      return `[omitted: ${label} (exceeds 25 MiB)]`
    case "entity_limit":
      return `[omitted: ${label} (page exceeds 100 MiB of attachments)]`
    case "unsafe_url":
    case "invalid_url":
      return `[omitted: ${label} (unsafe URL)]`
    default:
      return `[omitted: ${label} (download failed)]`
  }
}

type ConfluencePageTreeNode = {
  id: string
  title: string
  parentId: string | null
}

function decodeXmlEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#[0-9]+|amp|apos|gt|lt|quot);/gi,
    (entity, encoded: string) => {
      const named: Record<string, string> = {
        amp: "&",
        apos: "'",
        gt: ">",
        lt: "<",
        quot: '"',
      }
      const normalised = encoded.toLowerCase()
      if (normalised in named) return named[normalised] ?? entity
      const radix = normalised.startsWith("#x") ? 16 : 10
      const digits = normalised.slice(radix === 16 ? 2 : 1)
      const codePoint = Number.parseInt(digits, radix)
      if (
        !Number.isFinite(codePoint) ||
        codePoint < 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return entity
      }
      return String.fromCodePoint(codePoint)
    },
  )
}

function attrValue(attrs: string, name: string): string | undefined {
  const match = attrs.match(
    new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, "i"),
  )
  return match?.[1] === undefined ? undefined : decodeXmlEntities(match[1])
}

function attachmentFilename(inner: string): string | undefined {
  return attrValue(inner, "ri:filename")
}

function explicitExternalUrl(inner: string): string | undefined {
  const urlTag = inner.match(/<ri:url\b([^>]*)\/?\s*>/i)
  if (!urlTag) return undefined
  return attrValue(urlTag[1] ?? "", "ri:value")
}

function linkBodyText(inner: string): string | undefined {
  const cdata = inner.match(
    /<ac:plain-text-link-body>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/ac:plain-text-link-body>/i,
  )
  if (cdata?.[1] !== undefined) return cdata[1]
  const body = inner.match(/<ac:link-body>([\s\S]*?)<\/ac:link-body>/i)
  const text = body?.[1]?.replace(/<[^>]+>/g, "").trim()
  return text ? decodeXmlEntities(text) : undefined
}

function mediaFromInner(
  inner: string,
  attrs: string,
  asImage: boolean,
  fallbackAlt: string,
  externalKind: "external" | "link",
): ConfluenceStorageMatchMedia | undefined {
  const filename = attachmentFilename(inner)
  const alt =
    attrValue(attrs, "ac:alt") ||
    attrValue(attrs, "ac:title") ||
    linkBodyText(inner) ||
    filename ||
    fallbackAlt
  if (filename) {
    return { kind: "attachment", filename, asImage, alt }
  }
  const url = explicitExternalUrl(inner)
  if (url) {
    return externalKind === "link"
      ? { kind: "link", url, alt }
      : { kind: "external", url, asImage, alt }
  }
  const page = inner.match(/<ri:page\b([^>]*)\/?\s*>/i)
  const title = page ? attrValue(page[1] ?? "", "ri:content-title") : undefined
  if (externalKind === "link" && title) {
    return {
      kind: "page",
      title,
      spaceKey: attrValue(page?.[1] ?? "", "ri:space-key"),
      alt: linkBodyText(inner) || title,
    }
  }
  return undefined
}

function renderResolvedMedia(
  media: ConfluenceStorageMedia,
  resolved: ConfluenceMediaResolution,
): string {
  if (resolved.status === "stub") {
    return confluenceMediaStub({ label: media.alt, reason: resolved.reason })
  }
  const label = markdownLabel(media.alt)
  if (media.asImage) return `![${label}](${resolved.href})`
  return `[${label}](${resolved.href})`
}

type StorageMediaMatch = {
  start: number
  end: number
  block: boolean
  media: ConfluenceStorageMatchMedia
}

function collectStorageMedia(bodyStorage: string): StorageMediaMatch[] {
  const matches: StorageMediaMatch[] = []
  const cdataRanges = [
    ...bodyStorage.matchAll(/<!\[CDATA\[[\s\S]*?\]\]>/gi),
  ].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }))
  const patterns: Array<{
    regex: RegExp
    asImage: boolean
    block: boolean
    fallbackAlt: string
    externalKind: "external" | "link"
    filter?: (attrs: string) => boolean
  }> = [
    {
      regex: /<ac:image\b([^>]*)>([\s\S]*?)<\/ac:image>/gi,
      asImage: true,
      block: true,
      fallbackAlt: "image",
      externalKind: "external",
    },
    {
      regex: /<ac:link\b([^>]*)>([\s\S]*?)<\/ac:link>/gi,
      asImage: false,
      block: false,
      fallbackAlt: "attachment",
      externalKind: "link",
    },
    {
      regex:
        /<ac:structured-macro\b([^>]*)>([\s\S]*?)<\/ac:structured-macro>/gi,
      asImage: false,
      block: true,
      fallbackAlt: "attachment",
      externalKind: "external",
      filter: (attrs) => /\bac:name\s*=\s*["']view-file["']/i.test(attrs),
    },
  ]
  for (const pattern of patterns) {
    pattern.regex.lastIndex = 0
    let found = pattern.regex.exec(bodyStorage)
    while (found) {
      const attrs = found[1] ?? ""
      const start = found.index
      const end = found.index + found[0].length
      const insideCdata = cdataRanges.some(
        (range) => start >= range.start && start < range.end,
      )
      if (!insideCdata && (!pattern.filter || pattern.filter(attrs))) {
        const inner = found[2] ?? ""
        const media = mediaFromInner(
          inner,
          attrs,
          pattern.asImage,
          pattern.fallbackAlt,
          pattern.externalKind,
        )
        if (media) {
          matches.push({
            start,
            end,
            block: pattern.block,
            media,
          })
        }
      }
      found = pattern.regex.exec(bodyStorage)
    }
  }
  matches.sort((a, b) => a.start - b.start)
  const deduped: StorageMediaMatch[] = []
  for (const match of matches) {
    const overlapping = deduped.some(
      (existing) => match.start < existing.end && match.end > existing.start,
    )
    if (!overlapping) deduped.push(match)
  }
  return deduped
}

/** The text of an HTML fragment on one line: a break or a block end is a space. */
function inlineText(html: string): string {
  return html
    .replace(/<br\s*\/?>|<\/(p|div|li)>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

function htmlToMarkdown(
  input: string,
  resolveMedia?: (media: ConfluenceStorageMedia) => ConfluenceMediaResolution,
  /** The relative href of a mirrored page with this title, or undefined. */
  resolvePage?: (
    title: string,
    spaceKey: string | undefined,
  ) => string | undefined,
): string {
  const codeReplacements: string[] = []
  const withoutCodeMacros = input.replace(
    /<ac:structured-macro\b([^>]*)>([\s\S]*?)<\/ac:structured-macro>/gi,
    (source, attrs: string, inner: string) => {
      const macroName = attrValue(attrs, "ac:name")?.toLowerCase()
      if (macroName !== "code" && macroName !== "noformat") return source
      const cdata = inner.match(
        /<ac:plain-text-body\b[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/ac:plain-text-body>/i,
      )?.[1]
      const code =
        cdata ??
        decodeXmlEntities(inner.replace(/<[^>]+>/g, "")).replaceAll(
          "&nbsp;",
          " ",
        )
      const language =
        macroName === "code"
          ? decodeXmlEntities(
              inner.match(
                /<ac:parameter\b[^>]*ac:name\s*=\s*["']language["'][^>]*>([\s\S]*?)<\/ac:parameter>/i,
              )?.[1] ?? "",
            )
              .replace(/<[^>]+>/g, "")
              .trim()
          : ""
      const longestFence = Math.max(
        3,
        ...[...code.matchAll(/`+/g)].map((match) => match[0].length + 1),
      )
      const fence = "`".repeat(longestFence)
      const index = codeReplacements.push(
        `\n\n${fence}${language}\n${code}\n${fence}\n\n`,
      )
      return `${CODE_PLACEHOLDER_PREFIX}${index - 1}@@`
    },
  )
  const mediaMatches = collectStorageMedia(withoutCodeMacros)
  const replacements: string[] = []
  let withPlaceholders = ""
  let cursor = 0
  for (const [index, match] of mediaMatches.entries()) {
    withPlaceholders += withoutCodeMacros.slice(cursor, match.start)
    const media = match.media
    let rendered: string
    if (media.kind === "page") {
      const href = resolvePage?.(media.title, media.spaceKey)
      rendered = href
        ? `[${markdownLabel(media.alt)}](${href})`
        : markdownLabel(media.alt)
    } else if (media.kind === "link") {
      rendered = isConnectorAssetCredentialUrl(media.url, {
        includeGenericCredentials: true,
      })
        ? markdownLabel(media.alt)
        : `[${markdownLabel(media.alt)}](${media.url})`
    } else {
      rendered =
        resolveMedia === undefined
          ? ""
          : renderResolvedMedia(media, resolveMedia(media))
    }
    replacements[index] = match.block ? `\n\n${rendered}\n\n` : rendered
    withPlaceholders += `${MEDIA_PLACEHOLDER_PREFIX}${index}@@`
    cursor = match.end
  }
  withPlaceholders += withoutCodeMacros.slice(cursor)

  // An HTML anchor keeps its http(s) target, so the graph can join it.
  const withAnchors = withPlaceholders.replace(
    /<a\b([^>]*)>([\s\S]*?)<\/a>/gi,
    (_full, attrs: string, inner: string) => {
      const href = attrValue(attrs, "href")?.trim()
      const label = inner.replace(/<[^>]+>/g, "").trim()
      if (
        !href ||
        !/^https?:\/\//i.test(href) ||
        isConnectorAssetCredentialUrl(href, { includeGenericCredentials: true })
      ) {
        return inner
      }
      return `[${markdownLabel(label || href)}](${href.replace(/[\s()]/g, encodeURIComponent)})`
    },
  )

  // A table keeps its cells apart: one Markdown row for each row. Markdown
  // needs a header row, so the first row is the header. Entities in a cell
  // are decoded with the rest of the page below.
  const withTables = withAnchors.replace(
    /<table\b[^>]*>([\s\S]*?)<\/table>/gi,
    (_full, inner: string) => {
      const rows = [...inner.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
        .map(([, row = ""]) =>
          [...row.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)].map(
            ([, cell = ""]) => inlineText(cell).replaceAll("|", "\\|"),
          ),
        )
        .filter((cells) => cells.length)
      const [header, ...body] = rows
      if (!header) return ""
      return `\n\n${[header, header.map(() => "---"), ...body]
        .map((cells) => `| ${cells.join(" | ")} |`)
        .join("\n")}\n\n`
    },
  )

  // A heading stays a Markdown heading at its level, so the chunker splits
  // the page into its sections (ADR-051, chunk rule). An anchor macro is not
  // heading text. The text of another macro, such as a status, stays.
  const withHeadings = withTables.replace(
    /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi,
    (_full, level: string, inner: string) => {
      const text = inlineText(
        inner.replace(
          /<ac:structured-macro\b[^>]*ac:name\s*=\s*["']anchor["'][^>]*>[\s\S]*?<\/ac:structured-macro>/gi,
          "",
        ),
      )
      return text ? `\n\n${"#".repeat(Number(level))} ${text}\n\n` : "\n"
    },
  )

  const withLineBreaks = withHeadings
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr)>/gi, "\n")
  const withoutTags = withLineBreaks.replace(/<[^>]+>/g, "")
  const decoded = decodeXmlEntities(withoutTags).replaceAll("&nbsp;", " ")
  const withMedia = decoded.replace(
    new RegExp(`${MEDIA_PLACEHOLDER_PREFIX}(\\d+)@@`, "g"),
    (_full, index: string) => replacements[Number(index)] ?? "",
  )
  const restored = withMedia.replace(
    new RegExp(`${CODE_PLACEHOLDER_PREFIX}(\\d+)@@`, "g"),
    (_full, index: string) => codeReplacements[Number(index)] ?? "",
  )
  return redactCredentialBearingBareUrls(restored)
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

function titleSlug(title: string): string {
  const s = slugify(title, { lowercase: true })
  return s.length > 0 ? s : "untitled"
}

function buildChildrenByParent(
  pages: ConfluencePageTreeNode[],
): Map<string | null, string[]> {
  const m = new Map<string | null, string[]>()
  for (const p of pages) {
    const key = p.parentId
    const arr = m.get(key) ?? []
    arr.push(p.id)
    m.set(key, arr)
  }
  return m
}

function pageDirectorySegment(pageId: string): string {
  return `page--${connectorPathSegment(pageId)}`
}

function pageLeafFileName(title: string, pageId: string): string {
  return `${titleSlug(title)}--${connectorPathSegment(pageId)}.md`
}

/**
 * True for managed Confluence Markdown owned by `pageId`:
 * `…/<slug>--<pageId>.md` or `…/<dir>--<pageId>/index.md`.
 * Directory segments are immutable (`page--<pageId>/`); title-derived
 * leftovers (`parent/`, `parent--<pageId>/`) are pruned by a full reconcile.
 */
export function isManagedConfluenceMarkdownForPage(
  path: string,
  pageId: string,
): boolean {
  if (!path.startsWith(`${MANAGED_ROOT}/`) || path.includes("/_assets/")) {
    return false
  }
  const escaped = pageId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(
    `(?:^|/)${escaped === "" ? "(?!)" : `[^/]+--${escaped}`}(?:\\.md|/index\\.md)$`,
  ).test(path)
}

/**
 * Title-only leftovers such as `design/index.md` cannot be attributed to a
 * page id without reading the blob. A partial full reconcile must keep them.
 */
export function isAmbiguousLegacyConfluenceMarkdown(path: string): boolean {
  if (
    !path.startsWith(`${MANAGED_ROOT}/`) ||
    path.includes("/_assets/") ||
    path === `${MANAGED_ROOT}/config.yaml` ||
    !path.endsWith(".md")
  ) {
    return false
  }
  return !/(?:^|\/)[^/]+--[^/]+(?:\.md|\/index\.md)$/.test(path)
}

function ancestorPageIds(
  pageId: string,
  pagesById: Map<string, ConfluencePageTreeNode>,
  /** Confluence often parents “space root” pages under the space homepage; omit that id so paths start under `confluence/<spaceKey>/`. */
  pathRootSkipPageIds: Set<string>,
): string[] {
  const rev: string[] = []
  let cur = pagesById.get(pageId)
  while (cur?.parentId) {
    const parentId = cur.parentId
    if (!pagesById.has(parentId)) break
    if (pathRootSkipPageIds.has(parentId)) break
    rev.push(parentId)
    cur = pagesById.get(parentId)
  }
  rev.reverse()
  return rev
}

function pageHasSelectedDescendant(
  pageId: string,
  selectedIds: Set<string>,
  childrenByParent: Map<string | null, string[]>,
): boolean {
  const stack = [...(childrenByParent.get(pageId) ?? [])]
  while (stack.length) {
    const id = stack.pop()
    if (id === undefined) continue
    if (selectedIds.has(id)) return true
    stack.push(...(childrenByParent.get(id) ?? []))
  }
  return false
}

/** Relative repo path under `confluence/<spaceKey>/` for a synced page. */
export function buildConfluenceMarkdownRelPath(input: {
  spaceKey: string
  pageId: string
  pages: ConfluencePageTreeNode[]
  selectedIds: Set<string>
  /** Usually the space’s `homepageId` so top-level pages are not nested under a duplicate of the space name. */
  pathRootSkipPageIds?: Set<string>
}): string {
  const pathRootSkipPageIds = input.pathRootSkipPageIds ?? new Set()
  const pagesById = new Map(input.pages.map((p) => [p.id, p]))
  const childrenByParent = buildChildrenByParent(input.pages)
  const anc = ancestorPageIds(input.pageId, pagesById, pathRootSkipPageIds)
  const prefixSegs: string[] = []
  for (const id of anc) {
    const ancestor = pagesById.get(id)
    if (!ancestor) {
      throw new Error(
        `Confluence sync: missing path segment for ancestor page ${id}`,
      )
    }
    prefixSegs.push(pageDirectorySegment(ancestor.id))
  }
  const self = pagesById.get(input.pageId)
  if (!self) {
    throw new Error(
      `Confluence sync: missing path segment for page ${input.pageId}`,
    )
  }
  const prefix =
    `${MANAGED_ROOT}/${input.spaceKey}/` +
    (prefixSegs.length > 0 ? `${prefixSegs.join("/")}/` : "")

  const isBranch = pageHasSelectedDescendant(
    input.pageId,
    input.selectedIds,
    childrenByParent,
  )
  if (isBranch) {
    return `${prefix}${pageDirectorySegment(self.id)}/index.md`
  }
  return `${prefix}${pageLeafFileName(self.title, self.id)}`
}

export function extractConfluenceStorageMedia(
  bodyStorage: string,
): ConfluenceStorageMedia[] {
  return collectStorageMedia(bodyStorage)
    .map((match) => match.media)
    .filter(
      (media): media is ConfluenceStorageMedia =>
        media.kind === "attachment" || media.kind === "external",
    )
}

export function toConfluenceMarkdownFile(input: {
  spaceKey: string
  pageId: string
  title: string
  bodyStorage: string
  /** When the page was created in Confluence. */
  createdAt?: string | null
  /** When the page was last edited in Confluence. */
  updatedAt?: string | null
  pages: ConfluencePageTreeNode[]
  selectedIds: Set<string>
  pathRootSkipPageIds?: Set<string>
  resolveMedia?: (media: ConfluenceStorageMedia) => ConfluenceMediaResolution
  additionalAttachments?: Array<{
    label: string
    resolution: ConfluenceMediaResolution
  }>
}): { path: string; content: string } {
  const path = buildConfluenceMarkdownRelPath({
    spaceKey: input.spaceKey,
    pageId: input.pageId,
    pages: input.pages,
    selectedIds: input.selectedIds,
    pathRootSkipPageIds: input.pathRootSkipPageIds,
  })
  const pagesByTitle = new Map(input.pages.map((page) => [page.title, page]))
  const body = htmlToMarkdown(
    input.bodyStorage,
    input.resolveMedia,
    (title, spaceKey) => {
      if (spaceKey && spaceKey !== input.spaceKey) return undefined
      const target = pagesByTitle.get(title)
      if (!target || !input.selectedIds.has(target.id)) return undefined
      return pathPosix.relative(
        pathPosix.dirname(path),
        buildConfluenceMarkdownRelPath({ ...input, pageId: target.id }),
      )
    },
  )
  const additionalAttachments = (input.additionalAttachments ?? []).map(
    ({ label, resolution }) =>
      renderResolvedMedia(
        {
          kind: "attachment",
          filename: label,
          asImage: false,
          alt: label,
        },
        resolution,
      ),
  )
  // The front matter gives the times of the page in Confluence. Without
  // them, the hydrate dates the page at the commit of its first sync.
  const times = [
    input.createdAt ? `createdAt: ${JSON.stringify(input.createdAt)}` : null,
    input.updatedAt ? `updatedAt: ${JSON.stringify(input.updatedAt)}` : null,
  ].filter((line): line is string => line !== null)
  const frontMatter =
    times.length > 0
      ? [
          "---",
          "source: confluence",
          `pageId: ${JSON.stringify(input.pageId)}`,
          ...times,
          "---",
          "",
        ].join("\n")
      : ""
  const content = `${frontMatter}${[
    `# ${input.title}`,
    body,
    ...(additionalAttachments.length > 0
      ? ["## Attachments", ...additionalAttachments]
      : []),
  ]
    .filter(Boolean)
    .join("\n\n")}\n`
  return { path, content }
}

export function getManagedConfluenceRootPath(): string {
  return `${MANAGED_ROOT}/`
}
