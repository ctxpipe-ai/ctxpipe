import { createHash } from "node:crypto"

import slugify from "@sindresorhus/slugify"

import { convertFile } from "../../knowledge-plane/convert-file.js"
import {
  articleText,
  customerLine,
  customerPlainLine,
  withSafeLinks,
} from "../connectors/customer-text.js"
import type { GitFileChange } from "../git/file-change.js"
import { readClaudeArchive } from "./archive.js"
import type { ClaudeArtifact, ClaudeContent } from "./client.js"

/** Raise it when the same artifact gives another file. */
const FILE_FORMAT = 1

/** The most Markdown of one artifact. A longer text is cut. */
const MAX_BODY_CHARS = 150_000

/** The most pages of one artifact with many files. */
const MAX_PAGES = 50

/** The folder of the artifacts of one organization (ADR-093). */
export function claudeOrganizationRoot(organization: string): string {
  return `claude/artifacts/${organization}/`
}

/**
 * The folder of one artifact. Each artifact has its own, because the sources
 * sync gives ownership by folder.
 */
export function claudeArtifactRoot(organization: string, id: string): string {
  return `${claudeOrganizationRoot(organization)}${id}/`
}

/**
 * A short name for what the file of an artifact depends on. The same value
 * means the same file, so the content is not read again.
 */
export function claudeArtifactVersion(artifact: ClaudeArtifact): string {
  const { name, type, versionId, updatedAt } = artifact
  return createHash("sha256")
    .update(JSON.stringify([FILE_FORMAT, name, type, versionId, updatedAt]))
    .digest("hex")
    .slice(0, 16)
}

const KINDS: Record<string, string> = {
  code: "Page",
  claude_docs: "Claude Doc",
  claude_sheets: "Claude Sheet",
  claude_slides: "Slides",
  claude_design: "Design",
  claude_design_systems: "Design system",
  claude_motion: "Motion",
  claude_dashboards: "Dashboard",
}

/** `text` with each block from `open` to `close` replaced. Linear time. */
function replaceBlocks(
  text: string,
  open: RegExp,
  close: string,
  replace: (block: string) => string,
): string {
  // The search for the end needs the same offsets, so only ASCII changes.
  const lower = text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase())
  let out = ""
  let copied = 0
  open.lastIndex = 0
  for (let match = open.exec(lower); match; match = open.exec(lower)) {
    const at = lower.indexOf(close, match.index)
    // A block with no end: the HTML parser decides what it is.
    if (at < 0) break
    const tagEnd = lower.indexOf(">", at)
    const end = tagEnd < 0 ? text.length : tagEnd + 1
    out +=
      text.slice(copied, match.index) + replace(text.slice(match.index, at))
    copied = end
    open.lastIndex = end
  }
  return out + text.slice(copied)
}

/** The text of an SVG, one paragraph for each label. The input is HTML. */
function svgLabels(svg: string): string {
  return svg
    .replace(/<\/?tspan(?:\s[^<>]*)?>/gi, " ")
    .split(/<[^<>]*>/)
    .map((label) => label.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((label) => `<p>${label}</p>`)
    .join("")
}

/**
 * Prepare a page for the converter, which is a real HTML parser in its own
 * process. The converter skips an SVG, so its labels become paragraphs first.
 * Scripts, styles, and comments go before that, so that an SVG in the text of
 * a script is not read. Embedded data goes, because it is not text.
 */
function preparedHtml(html: string): string {
  const drop = () => ""
  let page = replaceBlocks(html, /<script(?=[\s>/])/g, "</script", drop)
  page = replaceBlocks(page, /<style(?=[\s>/])/g, "</style", drop)
  page = replaceBlocks(page, /<!--/g, "-->", drop)
  page = page.replace(/(["'(])data:[^"'()<>\s]*/gi, "$1")
  return replaceBlocks(page, /<svg(?=[\s>/])/g, "</svg", svgLabels)
}

/** The text of a file in the converter process, or null when it fails. */
async function converted(
  format: "html" | "docx" | "xlsx",
  bytes: Buffer,
): Promise<string | null> {
  const result = await convertFile(format, bytes, { timeoutMs: 10_000 })
  return result.kind === "text" ? result.text.trim() : null
}

type Body = {
  /** The Markdown, or null when ctxpipe cannot read the content. */
  text: string | null
  notes?: string[]
}

const SCRIPT_NOTE =
  "This page has scripts. Text or data that a script loads or draws is not in this file."

async function htmlBody(bytes: Buffer): Promise<Body> {
  const html = bytes.toString("utf8")
  return {
    text: await converted("html", Buffer.from(preparedHtml(html))),
    notes: /<script/i.test(html) ? [SCRIPT_NOTE] : [],
  }
}

/** One Word file for each tab of a Doc, or one Excel file of a Sheet. */
async function officeBody(
  format: "docx" | "xlsx",
  content: ClaudeContent,
): Promise<Body> {
  const files = readClaudeArchive(content.bytes, (path) =>
    path.toLowerCase().endsWith(`.${format}`),
  )
  if (!files?.length) return { text: null }
  const texts: string[] = []
  for (const [index, file] of files.slice(0, MAX_PAGES).entries()) {
    const text = await converted(format, file.bytes)
    if (text === null) return { text: null }
    texts.push(files.length > 1 ? `## Tab ${index + 1}\n\n${text}` : text)
  }
  return {
    text: texts.join("\n\n"),
    notes:
      files.length > MAX_PAGES
        ? [`This file has the first ${MAX_PAGES} of ${files.length} tabs.`]
        : [],
  }
}

/**
 * The pages of a version with more than one file. The API documents the ZIP
 * and its index, but not the format of a data file of Slides or Design. So
 * only the HTML and the Markdown files give text.
 */
async function filesBody(content: ClaudeContent): Promise<Body> {
  let others = 0
  const files = readClaudeArchive(content.bytes, (path) => {
    // The archive holds `<folder>/files.json` and `<folder>/files/<path>`.
    if (!/^[^/]+\/files\//.test(path)) return false
    if (/\.(?:html?|md|markdown)$/i.test(path)) return true
    if (!path.endsWith("/")) others += 1
    return false
  })
  if (!files) return { text: null }
  const pages = files
    .map(({ path, bytes }) => ({
      path: path.replace(/^[^/]+\/files\//, ""),
      bytes,
    }))
    .sort((a, b) => Number(isIndex(b.path)) - Number(isIndex(a.path)))
  const notes = new Set<string>()
  const texts: string[] = []
  for (const page of pages.slice(0, MAX_PAGES)) {
    const body: Body = /\.html?$/i.test(page.path)
      ? await htmlBody(page.bytes)
      : { text: page.bytes.toString("utf8").trim() }
    for (const note of body.notes ?? []) notes.add(note)
    if (!body.text) continue
    texts.push(
      pages.length > 1
        ? `## File ${customerLine(page.path, { maxChars: 200 })}\n\n${body.text}`
        : body.text,
    )
  }
  if (pages.length > MAX_PAGES)
    notes.add(`This file has the first ${MAX_PAGES} of ${pages.length} pages.`)
  if (others)
    notes.add(
      `The artifact has ${others} more file${others === 1 ? "" : "s"}, for example data or images. They are not in this file.`,
    )
  return { text: texts.join("\n\n"), notes: [...notes] }
}

const isIndex = (path: string) => /^index\.html?$/i.test(path)

async function bodyOf(
  type: string,
  content: ClaudeContent | null,
): Promise<Body> {
  if (!content) return { text: null }
  if (type === "claude_docs") return officeBody("docx", content)
  if (type === "claude_sheets") return officeBody("xlsx", content)
  switch (content.mime) {
    case "application/zip":
      return filesBody(content)
    case "text/html":
    case "application/xhtml+xml":
    case "image/svg+xml":
      return htmlBody(content.bytes)
    case "text/markdown":
    case "text/x-markdown":
    case "text/plain":
      return { text: content.bytes.toString("utf8").trim() }
    default:
      return { text: null }
  }
}

/** The text up to the cap, at the end of a paragraph or a line. */
function cutBody(text: string): string {
  const head = text.slice(0, MAX_BODY_CHARS)
  const end = Math.max(head.lastIndexOf("\n\n"), head.lastIndexOf("\n"))
  return end > MAX_BODY_CHARS / 2 ? head.slice(0, end) : head
}

/**
 * The file of one artifact. `content` is null when the API cannot export it:
 * the file then has the title and says so. The text is untrusted, so it gets
 * the rules of support tickets (`full`), which also remove email addresses.
 */
export async function claudeArtifactFile(
  artifact: ClaudeArtifact,
  content: ClaudeContent | null,
): Promise<GitFileChange> {
  const title = artifact.name ?? "Untitled artifact"
  const body = await bodyOf(artifact.type, content)
  const text = body.text ?? ""
  const long = text.length > MAX_BODY_CHARS
  const notes = [
    ...(body.notes ?? []),
    ...(body.text === null
      ? ["ctxpipe cannot read the content of this artifact."]
      : text
        ? []
        : ["ctxpipe found no text in this artifact."]),
    ...(long ? ["The text is too long. This file has the first part."] : []),
    "Claude gives ctxpipe no link to an artifact and no name of its owner. To open it, search for the title in Claude.",
  ]
  const fields: Array<[string, string | null]> = [
    ["source", "claude"],
    ["type", "artifact"],
    ["artifact_id", artifact.id],
    ["artifact_type", artifact.type],
    ["organization_id", artifact.organization],
    ["version", artifact.versionId],
    ["updated_at", artifact.updatedAt],
  ]
  const slug =
    slugify(customerPlainLine(title, { maxChars: 200 })).slice(0, 80) ||
    "untitled"
  return {
    path: `${claudeArtifactRoot(artifact.organization, artifact.id)}${slug}.md`,
    content: [
      "---",
      ...fields.flatMap(([name, value]) =>
        value === null ? [] : [`${name}: ${JSON.stringify(value)}`],
      ),
      "---",
      "",
      `# ${customerLine(title, { maxChars: 300 })}`,
      "",
      `- Kind: ${KINDS[artifact.type] ?? "Artifact"}`,
      ...notes.map((note) => `- ${note}`),
      "",
      ...(text
        ? [
            articleText(
              withSafeLinks(long ? cutBody(text) : text, "full"),
              "full",
            ).trim(),
            "",
          ]
        : []),
    ].join("\n"),
  }
}
