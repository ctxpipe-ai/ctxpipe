import { createHash } from "node:crypto"

import slugify from "@sindresorhus/slugify"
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

/** The most text of one file. It is about 200 pages. */
const TEXT_MAX_CHARS = 500_000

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

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
}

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
): { markdown: string; assets: GitFileChange[] } {
  const assets = new Map<string, GitFileChange>()
  const save = (url: string): string | null => {
    const data = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=]+)$/.exec(url)
    const extension = IMAGE_EXTENSIONS[data?.[1] ?? ""]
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
  const notCopied = (alt: string) =>
    `_Image not copied${alt.trim() ? `: ${alt.trim()}` : ""}_`

  // A reference definition: `[image1]: <data:image/png;base64,…>`. The label
  // of a definition has no upper and lower case.
  const references = new Map<string, string | null>()
  const text = markdown.replace(
    /^ {0,3}\[([^\]\n]+)\]:[ \t]*<?(data:[^\s>]+)>?[ \t]*$/gm,
    (_match, label: string, url: string) => {
      references.set(label.toLowerCase(), save(url))
      return ""
    },
  )
  // The other definitions, for example of a remote image.
  const definition = /^ {0,3}\[([^\]\n]+)\]:[^\n]*$/gm
  const remote = new Set(
    [...text.matchAll(definition)].map(([, label = ""]) => label.toLowerCase()),
  )
  const images = new Set<string>()
  const withoutReferences = text.replace(
    /!\[((?:\\.|[^\][\\\n]){0,2000})\](?:\[([^\][\n]{0,200})\])?(?!\()/g,
    (match, alt: string, label: string | undefined) => {
      const key = (label || alt).toLowerCase()
      // `![text]` with no definition is only a text.
      if (label === undefined && !references.has(key) && !remote.has(key))
        return match
      images.add(key)
      const path = references.get(key)
      return path ? `![${alt}](${path})` : notCopied(alt)
    },
  )
  // The URL of an image that is not copied must not stay in Git (ADR-028). A
  // definition that a link uses too stays.
  const links = new Set(
    [
      ...withoutReferences
        .replace(definition, "")
        .matchAll(/\[([^\][\n]{1,200})\](?!\()/g),
    ].map(([, label = ""]) => label.toLowerCase()),
  )
  const body = withoutReferences.replace(definition, (match, label: string) => {
    const key = label.toLowerCase()
    return images.has(key) && !links.has(key) ? "" : match
  })
  return {
    markdown: body.replace(
      /!\[((?:\\.|[^\][\\\n]){0,2000})\]\(<?([^()\s>]+(?:\([^()\s>]*\)[^()\s>]*)*)>?(?:[ \t]+"[^"\n]{0,2000}")?\)/g,
      (match, alt: string, url: string) => {
        if (assets.has(url)) return match
        const path = save(url)
        return path ? `![${alt}](${path})` : notCopied(alt)
      },
    ),
    assets: [...assets.values()],
  }
}

/** The first `TEXT_MAX_CHARS` of a text, cut at the end of a line. */
function cut(text: string): { text: string; isCut: boolean } {
  if (text.length <= TEXT_MAX_CHARS) return { text, isCut: false }
  const end = text.lastIndexOf("\n", TEXT_MAX_CHARS)
  return {
    text: text.slice(0, end > 0 ? end : TEXT_MAX_CHARS),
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
    if (file.mimeType === GOOGLE_DRIVE_MIME_TYPES.document) {
      const converted = withImageFiles(exported, input.assetPool)
      assets = converted.assets
      full = markdownWithoutEmails(converted.markdown).trim()
    } else if (exported.trim()) {
      // Slides and Sheets are not Markdown: their text stays as it is.
      full = withoutEmailAddresses(exported.replace(/\n$/, ""))
    }
    const { text, isCut } = cut(full)
    if (file.mimeType === GOOGLE_DRIVE_MIME_TYPES.spreadsheet)
      sections.push(
        `_This file holds the first sheet only. See all sheets in ${product}: ${url}_`,
        text ? codeBlock("csv", text) : "_The first sheet is empty._",
      )
    else sections.push(text || "_This file has no text._")
    if (isCut)
      sections.push(
        `_The text is cut here, because the file is very long. See all of it in ${product}: ${url}_`,
      )
  }
  return [
    { path: "index.md", content: `${sections.join("\n\n")}\n` },
    ...assets,
  ]
}
