import { createHash } from "node:crypto"

import slugify from "@sindresorhus/slugify"
import { QuoteType, Tokenizer } from "htmlparser2"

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

/** The most Markdown of one artifact. A longer text is cut. */
const MAX_BODY_CHARS = 150_000

/**
 * The text of the parts (files or tabs) of one artifact, in their order, until
 * the file is full or the time is over. `count` is the number of parts read.
 */
async function readParts<P>(
  parts: readonly P[],
  read: (part: P, index: number) => Promise<string | null>,
): Promise<{ texts: string[]; count: number }> {
  const stopAt = Date.now() + 60_000
  const texts: string[] = []
  let chars = 0
  let count = 0
  for (const part of parts) {
    if (chars > MAX_BODY_CHARS || Date.now() > stopAt) break
    const text = await read(part, count)
    count += 1
    if (!text) continue
    texts.push(text)
    chars += text.length
  }
  return { texts, count }
}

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

const titleOf = ({ name }: ClaudeArtifact) => name ?? "Untitled artifact"

/** The path of the file of an artifact. It changes with the title. */
export function claudeArtifactPath(artifact: ClaudeArtifact): string {
  const { organization, id } = artifact
  const slug = slugify(
    customerPlainLine(titleOf(artifact), { maxChars: 200 }),
  ).slice(0, 80)
  return `${claudeArtifactRoot(organization, id)}${slug || "untitled"}.md`
}

/**
 * A short name for what the file of an artifact depends on. The same value
 * means the same file, so the content is not read again.
 */
export function claudeArtifactVersion(artifact: ClaudeArtifact): string {
  const { name, type, versionId, updatedAt } = artifact
  // Raise it when the same artifact gives another file.
  const fileFormat = 1
  return createHash("sha256")
    .update(JSON.stringify([fileFormat, name, type, versionId, updatedAt]))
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

/**
 * Prepare a page for the converter, which is a real HTML parser in its own
 * process and drops scripts, styles, and comments. The converter also skips an
 * SVG, so its labels become paragraphs here. A `data:` value of an attribute
 * goes, because it is not text and can be very long. The tokenizer of
 * `htmlparser2` gives the positions in one pass. It builds no tree, so nesting
 * costs nothing.
 */
function preparedHtml(html: string): { html: string; scripts: boolean } {
  let out = ""
  let copied = 0
  const replace = (start: number, end: number, text: string) => {
    out += html.slice(copied, start) + text
    copied = end
  }
  let scripts = false
  let tag = ""
  /** The text is that of a script or a style. */
  let isCode = false
  let value: [start: number, end: number] | null = null

  let svgStart = 0
  let svgDepth = 0
  let labels: string[] = []
  let label = ""
  let labelChars = 0
  const endLabel = () => {
    const text = label.replace(/\s+/g, " ").trim()
    if (text) labels.push(`<p>${text}</p>`)
    label = ""
  }
  const addLabel = (text: string) => {
    // The file has no space for more, so a crafted SVG fills no memory.
    if (labelChars > MAX_BODY_CHARS) return
    labelChars += text.length
    label += text.replaceAll("<", "&lt;")
  }
  // A `tspan` is a part of a label. Each other tag ends the label.
  const markLabel = () => (tag === "tspan" ? addLabel(" ") : endLabel())
  const closeSvg = (end: number) => {
    svgDepth -= 1
    if (svgDepth > 0) return
    endLabel()
    replace(svgStart, end, labels.join(""))
    labels = []
  }
  const ignore = () => {}

  const tokenizer = new Tokenizer(
    { decodeEntities: false },
    {
      onopentagname(start, end) {
        tag = html.slice(start, end).toLowerCase()
        isCode = tag === "script" || tag === "style"
        if (tag === "script") scripts = true
        if (svgDepth > 0) markLabel()
        if (tag !== "svg") return
        if (svgDepth === 0) svgStart = start - 1
        svgDepth += 1
      },
      onselfclosingtag(end) {
        isCode = false
        if (tag === "svg" && svgDepth > 0) closeSvg(end + 1)
      },
      onclosetag(start, end) {
        tag = html.slice(start, end).toLowerCase()
        isCode = false
        if (svgDepth === 0) return
        markLabel()
        if (tag !== "svg") return
        const close = html.indexOf(">", end)
        closeSvg(close < 0 ? html.length : close + 1)
      },
      ontext(start, end) {
        if (svgDepth > 0 && !isCode) addLabel(html.slice(start, end))
      },
      onattribname() {
        value = null
      },
      onattribdata(start, end) {
        value = [value?.[0] ?? start, end]
      },
      onattribend(quote) {
        if (!value || svgDepth > 0) return
        const [start, end] = value
        if (/^\s*data:/i.test(html.slice(start, Math.min(end, start + 50))))
          replace(start, end, quote === QuoteType.Unquoted ? '""' : "")
      },
      onend() {
        if (svgDepth === 0) return
        svgDepth = 1
        closeSvg(html.length)
      },
      onattribentity: ignore,
      oncdata: ignore,
      oncomment: ignore,
      ondeclaration: ignore,
      onopentagend: ignore,
      onprocessinginstruction: ignore,
      ontextentity: ignore,
    },
  )
  tokenizer.write(html)
  tokenizer.end()
  return { html: out + html.slice(copied), scripts }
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

async function htmlBody(bytes: Buffer): Promise<Body> {
  const { html, scripts } = preparedHtml(bytes.toString("utf8"))
  return {
    text: await converted("html", Buffer.from(html)),
    notes: scripts
      ? [
          "This page has scripts. Text or data that a script loads or draws is not in this file.",
        ]
      : [],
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
  let unreadable = false
  const { texts, count } = await readParts(files, async (file, index) => {
    const text = await converted(format, file.bytes)
    if (text === null) unreadable = true
    return files.length > 1 ? `## Tab ${index + 1}\n\n${text ?? ""}` : text
  })
  if (unreadable) return { text: null }
  return {
    text: texts.join("\n\n"),
    notes:
      count < files.length
        ? [`This file has the first ${count} of ${files.length} tabs.`]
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
  const { texts, count } = await readParts(pages, async (page) => {
    const body: Body = /\.html?$/i.test(page.path)
      ? await htmlBody(page.bytes)
      : { text: page.bytes.toString("utf8").trim() }
    for (const note of body.notes ?? []) notes.add(note)
    return body.text && pages.length > 1
      ? `## File ${customerLine(page.path, { maxChars: 200 })}\n\n${body.text}`
      : body.text
  })
  if (count < pages.length)
    notes.add(`This file has the first ${count} of ${pages.length} pages.`)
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

/** The text up to the cap, at the end of a line. */
function cutBody(text: string): string {
  const head = text.slice(0, MAX_BODY_CHARS)
  const end = head.lastIndexOf("\n")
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
  const title = titleOf(artifact)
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
  return {
    path: claudeArtifactPath(artifact),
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
              withSafeLinks(long ? cutBody(text) : text),
              "full",
            ).trim(),
            "",
          ]
        : []),
    ].join("\n"),
  }
}
