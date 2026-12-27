import { createHash } from "node:crypto"

import slugify from "@sindresorhus/slugify"
import { fromMarkdown } from "mdast-util-from-markdown"
import { stringify } from "yaml"

import { GOOGLE_DRIVE_MIME_TYPES } from "../../domain/workspace-sources/providers/google-drive.js"
import {
  CONNECTOR_ASSET_MAX_BYTES,
  CONNECTOR_ENTITY_MAX_ASSETS,
  type ConnectorAssetBytePool,
  connectorAssetCommitFile,
  consumeConnectorAssetBytePool,
} from "../connectors/assets.js"
import { withoutEmails } from "../connectors/customer-text.js"
import type { GitFileChange } from "../git/file-change.js"
import type { GoogleDriveFile } from "./client.js"

/**
 * The folder of one picked file. The title comes from the source file, not
 * from Google Drive, so a new name in Google Drive moves nothing.
 */
export function googleDriveFileRoot(file: {
  id: string
  title: string
}): string {
  const slug = slugify(file.title, { lowercase: true }).slice(0, 80)
  return `google-drive/files/${slug || "untitled"}--${file.id}/`
}

const TYPES = {
  [GOOGLE_DRIVE_MIME_TYPES.document]: {
    type: "document",
    product: "Google Docs",
    path: "document",
  },
  [GOOGLE_DRIVE_MIME_TYPES.presentation]: {
    type: "presentation",
    product: "Google Slides",
    path: "presentation",
  },
  [GOOGLE_DRIVE_MIME_TYPES.spreadsheet]: {
    type: "spreadsheet",
    product: "Google Sheets",
    path: "spreadsheets",
  },
} as const satisfies Record<GoogleDriveFile["mimeType"], object>

/**
 * A text without the email addresses in it. An SSH clone URL
 * (`git@github.com:acme/web.git`) is not an address, and stays.
 */
export function withoutEmailAddresses(text: string): string {
  return text
    .split(/((?<![\w.+%-])git@[\w.-]{1,253}:[\w./~-]+)/)
    .map((part, index) =>
      index % 2 ? part : withoutEmails(part, (label) => `[${label}]`),
    )
    .join("")
}

/** The same for Markdown. A link to an address keeps its text. */
const markdownWithoutEmails = (markdown: string) =>
  withoutEmailAddresses(
    markdown
      .replace(
        /(?<!!)\[([^\][\n]{0,1000})\]\(<?mailto:[^()\n]{0,1000}\)/gi,
        "$1",
      )
      // The Markdown export of Google writes a needless `\` inside a word.
      .replace(/(?<=[\p{L}\p{N}])\\([.-])(?=[\p{L}\p{N}])/gu, "$1"),
  )

const line = (text: string) =>
  withoutEmailAddresses(text.replace(/\s+/g, " ").trim())

const notCopied = (alt: string) =>
  `_Image not copied${alt.trim() ? `: ${line(alt)}` : ""}_`

/**
 * The images of a document. The Markdown export holds each image as a `data:`
 * URL, in the link itself or in a reference definition. Each one becomes a
 * file in `assets/`, named by its content, so an image that did not change
 * gives no commit. An image that does not fit the limits (ADR-028), or that
 * is not in the export, becomes a text.
 *
 * The document is untrusted, so each pattern stops at the next `[` or `(`: a
 * long line of `![` must not start a read to the end of the line each time.
 */
function withImageFiles(
  markdown: string,
  pool: ConnectorAssetBytePool,
): { markdown: string; isCut: boolean; assets: GitFileChange[] } {
  const extensions: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
  }
  const assets = new Map<string, GitFileChange>()
  const save = (url: string): string | null => {
    const data = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=]+)$/.exec(url)
    const extension = extensions[data?.[1] ?? ""]
    if (!extension || !data?.[2]) return null
    const bytes = Buffer.from(data[2], "base64")
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16)
    const name = `assets/${hash}.${extension}`
    if (assets.has(name)) return name
    if (
      bytes.byteLength > CONNECTOR_ASSET_MAX_BYTES ||
      assets.size >= CONNECTOR_ENTITY_MAX_ASSETS ||
      !consumeConnectorAssetBytePool(pool, bytes.byteLength)
    )
      return null
    assets.set(name, connectorAssetCommitFile(name, bytes))
    return name
  }
  // A reference definition: `[image1]: <data:image/png;base64,…>`.
  const references = new Map<string, string | null>()
  const text = markdown
    .replace(
      /^\[([^\]\n]+)\]:[ \t]*<?(data:[^\s>]+)>?[ \t]*$/gm,
      (_match, label: string, url: string) => {
        references.set(label, save(url))
        return ""
      },
    )
    .replace(
      /!\[((?:\\.|[^\][\\\n]){0,2000})\]\[([^\][\n]{0,200})\]/g,
      (match, alt: string, label: string) => {
        if (!references.has(label)) return match
        const path = references.get(label)
        return path ? `![${alt}](${path})` : notCopied(alt)
      },
    )
    .replace(
      /!\[((?:\\.|[^\][\\\n]){0,2000})\]\(<?(data:[^()\s>]+)>?\)/g,
      (_match, alt: string, url: string) => {
        const path = save(url)
        return path ? `![${alt}](${path})` : notCopied(alt)
      },
    )
  return { ...withoutOtherImages(text, assets), assets: [...assets.values()] }
}

type MarkdownNode = {
  type: string
  alt?: string | null
  url?: string
  value?: string
  identifier?: string
  children?: MarkdownNode[]
  position?: { start: { offset?: number }; end: { offset?: number } }
}

/**
 * Makes a text of each image that is not in `assets`, and removes its URL,
 * also from a definition that no link uses: such a URL can be private or can
 * expire (ADR-028). Google embeds the images of a document, so a document
 * normally has no other image, and then no parser runs. The parser can need
 * quadratic time, so it gets at most 50,000 characters.
 */
function withoutOtherImages(
  markdown: string,
  assets: ReadonlyMap<string, unknown>,
): { markdown: string; isCut: boolean } {
  const others = markdown.replace(
    /!\[(?:\\.|[^\][\\\n]){0,2000}\]\(assets\/[0-9a-f]{16}\.[a-z]+\)/g,
    "",
  )
  if (!/!\[|<img/i.test(others)) return { markdown, isCut: false }
  const { text, isCut } = cut(markdown, 50_000)
  const nodes: MarkdownNode[] = []
  try {
    const visit = (node: MarkdownNode) => {
      nodes.push(node)
      node.children?.forEach(visit)
    }
    visit(
      fromMarkdown(text, {
        extensions: [{ disable: { null: ["attention"] } }],
      }),
    )
  } catch {
    // A very deep nesting ends the stack of the parser.
    return {
      markdown: text.replace(/https?:\/\/[^\s<>)\]]+/gi, "[link removed]"),
      isCut,
    }
  }
  const identifiers = (type: string) =>
    new Set(
      nodes.filter((node) => node.type === type).map((node) => node.identifier),
    )
  const images = identifiers("imageReference")
  const links = identifiers("linkReference")
  let result = ""
  let end = 0
  for (const node of nodes) {
    const isImage =
      node.type === "imageReference" ||
      (node.type === "image" && !assets.has(node.url ?? "")) ||
      (node.type === "html" && /<img/i.test(node.value ?? ""))
    const isDefinition =
      node.type === "definition" &&
      images.has(node.identifier) &&
      !links.has(node.identifier)
    if (!isImage && !isDefinition) continue
    result += text.slice(end, node.position?.start.offset)
    if (isImage) result += notCopied(node.alt ?? "")
    end = node.position?.end.offset ?? end
  }
  return { markdown: result + text.slice(end), isCut }
}

/** The first `maxChars` of a text, cut at the end of a line. */
function cut(text: string, maxChars: number): { text: string; isCut: boolean } {
  if (text.length <= maxChars) return { text, isCut: false }
  const end = text.lastIndexOf("\n", maxChars)
  return {
    text: text.slice(0, end > 0 ? end : maxChars),
    isCut: true,
  }
}

/** A code block whose fence is longer than each backtick run in the text. */
function codeBlock(language: string, text: string): string {
  let longest = 2
  for (const [run] of text.matchAll(/`+/g))
    longest = Math.max(longest, run.length)
  const fence = "`".repeat(longest + 1)
  return `${fence}${language}\n${text}\n${fence}`
}

/**
 * The files of one picked file, with their paths in its folder: `index.md`,
 * and the images of a document.
 * `text` is the export, or null when the file is larger than the export limit
 * of Google.
 */
export function googleDriveFileChanges(input: {
  file: GoogleDriveFile
  text: string | null
  /** The image budget of the whole sync. */
  assetPool: ConnectorAssetBytePool
}): GitFileChange[] {
  const { file } = input
  const { type, product, path } = TYPES[file.mimeType]
  const url = `https://docs.google.com/${path}/d/${file.id}`
  const title = line(file.name) || "Untitled"
  const owner = line(file.owners?.[0]?.displayName ?? "")
  const metadata = {
    source: "google-drive",
    type,
    id: file.id,
    url,
    title,
    ...(owner ? { owner } : {}),
    createdAt: file.createdTime,
    updatedAt: file.modifiedTime,
  }
  const sections = [`---\n${stringify(metadata).trimEnd()}\n---`, `# ${title}`]
  let assets: GitFileChange[] = []
  if (input.text === null) {
    sections.push(
      `_This file is larger than the 10 MB that Google exports, so ctxpipe has no copy of its text. Open it in ${product}: ${url}_`,
    )
  } else {
    // Google starts a plain text export with a byte order mark.
    const exported = input.text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
    let full = ""
    let isImageCut = false
    if (file.mimeType === GOOGLE_DRIVE_MIME_TYPES.document) {
      const converted = withImageFiles(exported, input.assetPool)
      assets = converted.assets
      isImageCut = converted.isCut
      full = markdownWithoutEmails(converted.markdown).trim()
    } else if (exported.trim()) {
      // Slides and Sheets are not Markdown: their text stays as it is.
      full = withoutEmailAddresses(exported.replace(/\n$/, ""))
    }
    // The most text of one file is about 200 pages.
    const { text, isCut } = cut(full, 500_000)
    if (file.mimeType === GOOGLE_DRIVE_MIME_TYPES.spreadsheet)
      sections.push(
        `_This file holds the first sheet only. See all sheets in ${product}: ${url}_`,
        text ? codeBlock("csv", text) : "_The first sheet is empty._",
      )
    else sections.push(text || "_This file has no text._")
    if (isCut || isImageCut)
      sections.push(
        `_The text is cut here, because the file is very long. See all of it in ${product}: ${url}_`,
      )
  }
  return [
    { path: "index.md", content: `${sections.join("\n\n")}\n` },
    ...assets,
  ]
}
