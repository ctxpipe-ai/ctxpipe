import {
  cleanJiraParts,
  cleanJiraText,
  escapeJiraText,
  jiraInline,
  jiraLine,
  jiraLinkUrl,
  jiraWebUrl,
} from "./text.js"

/**
 * One node of the Atlassian Document Format (ADF), the JSON form of rich text
 * in the Jira REST API v3.
 * https://developer.atlassian.com/cloud/jira/platform/apis/document/structure/
 */
type AdfNode = {
  type: string
  text?: string
  attrs?: Record<string, unknown>
  marks?: AdfNode[]
  content?: AdfNode[]
}

/** The most nested nodes that the converter reads. Jira stays far below it. */
const MAX_DEPTH = 100

type Context = {
  /** The Markdown of an attachment of the issue by its file name, or null. */
  attachment: (filename: string) => string | null
  depth: number
}

function isNode(value: unknown): value is AdfNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  )
}

function childrenOf(node: AdfNode): AdfNode[] {
  return Array.isArray(node.content) ? node.content.filter(isNode) : []
}

/**
 * The inline children of a node. The text nodes next to each other are one
 * text for a reader, so they are clean as one text.
 */
function inlineChildrenOf(node: AdfNode): AdfNode[] {
  const runs: AdfNode[][] = []
  let run: AdfNode[] | null = null
  for (const child of childrenOf(node)) {
    if (typeof child.text !== "string") {
      run = null
      runs.push([child])
    } else if (run) run.push(child)
    else runs.push((run = [child]))
  }
  return runs.flatMap((nodes) => {
    if (typeof nodes[0]?.text !== "string") return nodes
    const texts = cleanJiraParts(nodes.map((child) => child.text ?? ""))
    return nodes
      .map((child, index) => ({ ...child, text: texts[index] ?? "" }))
      .filter((child) => child.text)
  })
}

function attr(node: AdfNode, name: string): string {
  const value = node.attrs?.[name]
  return typeof value === "string" || typeof value === "number"
    ? String(value)
    : ""
}

/** The longest run of backticks decides the fence, so code cannot end it. */
function fenceFor(text: string, least: number): string {
  const longest = Math.max(
    0,
    ...Array.from(text.matchAll(/`+/g), (run) => run[0].length),
  )
  return "`".repeat(Math.max(least, longest + 1))
}

function inlineCode(text: string): string {
  const line = text.replace(/\n/g, " ")
  const fence = fenceFor(line, 1)
  const pad = /^`|`$/.test(line) ? " " : ""
  return `${fence}${pad}${line}${pad}${fence}`
}

/** `mark` around the text, with the outer spaces outside of the marks. */
function wrapped(text: string, mark: string): string {
  const [, before = "", inner = "", after = ""] =
    /^(\s*)([\s\S]*?)(\s*)$/.exec(text) ?? []
  return inner ? `${before}${mark}${inner}${mark}${after}` : text
}

function textNode(node: AdfNode): string {
  const raw = cleanJiraText(node.text ?? "")
  const marks = (node.marks ?? []).filter(isNode)
  const has = (type: string) => marks.some((mark) => mark.type === type)
  let out = has("code") ? inlineCode(raw) : escapeJiraText(raw)
  if (has("strong")) out = wrapped(out, "**")
  if (has("em")) out = wrapped(out, "*")
  if (has("strike")) out = wrapped(out, "~~")
  const link = marks.find((mark) => mark.type === "link")
  const url = link ? jiraLinkUrl(link.attrs?.href) : null
  if (!url || !raw.trim()) return out
  // A link whose text is its URL stays one URL, so that the text of the file
  // names it one time.
  return raw.trim() === link?.attrs?.href ? url : `[${out}](${url})`
}

/** The URL of a card, or a mark for a URL that carries a credential. */
const cardText = (node: AdfNode) =>
  jiraLinkUrl(node.attrs?.url) ??
  (jiraWebUrl(node.attrs?.url) ? "\\[link removed\\]" : "")

function mediaText(node: AdfNode, context: Context): string {
  const alt = attr(node, "alt")
  // The URL of an external image can be signed or expire, so it stays out of
  // git (ADR-028). The host tells where the image is.
  const url =
    attr(node, "type") === "external" ? jiraWebUrl(node.attrs?.url) : null
  if (url)
    return `\\[image${alt ? `: ${jiraInline(alt)}` : ""}, on ${jiraInline(url.hostname)}\\]`
  return (
    (alt && context.attachment(alt)) ||
    `\\[file${alt ? `: ${jiraInline(alt)}` : ""}, see the attachments\\]`
  )
}

function inlineNode(node: AdfNode, context: Context): string {
  switch (node.type) {
    case "text":
      return textNode(node)
    case "hardBreak":
      return "\\\n"
    case "mention":
      return jiraInline(attr(node, "text") || "@unknown")
    case "emoji":
      return jiraInline(attr(node, "text") || attr(node, "shortName"))
    case "status":
      return `\\[${jiraInline(attr(node, "text"))}\\]`
    case "date": {
      const time = new Date(Number(attr(node, "timestamp")))
      return Number.isNaN(time.getTime()) ? "" : time.toISOString().slice(0, 10)
    }
    case "inlineCard":
      return cardText(node)
    case "media":
    case "mediaInline":
      return mediaText(node, context)
    default:
      // An inline node that this version does not know keeps its text.
      return node.text !== undefined
        ? textNode(node)
        : inlineNodes(node, context)
  }
}

function inlineNodes(node: AdfNode, context: Context): string {
  if (context.depth > MAX_DEPTH) return ""
  const inner = { ...context, depth: context.depth + 1 }
  return inlineChildrenOf(node)
    .map((child) => inlineNode(child, inner))
    .join("")
}

const BLOCK_TYPES = new Set([
  "blockCard",
  "blockquote",
  "bodiedExtension",
  "bulletList",
  "codeBlock",
  "decisionList",
  "embedCard",
  "expand",
  "extension",
  "heading",
  "layoutColumn",
  "layoutSection",
  "mediaGroup",
  "mediaSingle",
  "nestedExpand",
  "orderedList",
  "panel",
  "paragraph",
  "rule",
  "table",
  "taskList",
])

const prefixed = (text: string, first: string, rest: string) =>
  text
    .split("\n")
    .map((line, index) =>
      index === 0 ? `${first}${line}` : line ? `${rest}${line}` : "",
    )
    .join("\n")

function listItem(node: AdfNode, marker: string, context: Context): string {
  const body = childrenOf(node).some((child) => BLOCK_TYPES.has(child.type))
    ? blockNodes(node, context, "\n")
    : inlineNodes(node, context)
  return prefixed(body, marker, " ".repeat(marker.length))
}

function tableText(node: AdfNode, context: Context): string {
  const rows = childrenOf(node).map((row) =>
    childrenOf(row).map((cell) =>
      blockNodes(cell, context, "\n")
        // A hard break ends with a backslash, which would escape the cell mark.
        .replace(/\\?\n+/g, "<br>")
        .replace(/(?<!\\)\|/g, "\\|"),
    ),
  )
  const width = Math.max(0, ...rows.map((row) => row.length))
  if (!width) return ""
  const line = (cells: string[]) =>
    `| ${Array.from({ length: width }, (_, index) => cells[index] ?? "").join(" | ")} |`
  const [head = [], ...body] = rows
  return [line(head), line(Array(width).fill("---")), ...body.map(line)].join(
    "\n",
  )
}

function blockNode(node: AdfNode, context: Context): string {
  switch (node.type) {
    case "paragraph":
      return inlineNodes(node, context).trim()
    case "heading": {
      // The file has its own title (1) and sections (2).
      const level = Math.min(
        6,
        Math.max(1, Number(attr(node, "level")) || 1) + 2,
      )
      const text = inlineNodes(node, context).replace(/\\?\n/g, " ").trim()
      return text ? `${"#".repeat(level)} ${text}` : ""
    }
    case "bulletList":
      return childrenOf(node)
        .map((item) => listItem(item, "- ", context))
        .join("\n")
    case "orderedList": {
      const start = Number(attr(node, "order") || 1) || 1
      return childrenOf(node)
        .map((item, index) => listItem(item, `${start + index}. `, context))
        .join("\n")
    }
    case "taskList":
      return childrenOf(node)
        .map((item) =>
          item.type === "taskList"
            ? prefixed(blockNode(item, context), "  ", "  ")
            : listItem(
                item,
                attr(item, "state") === "DONE" ? "- [x] " : "- [ ] ",
                context,
              ),
        )
        .join("\n")
    case "decisionList":
      return childrenOf(node)
        .map((item) => listItem(item, "- Decision: ", context))
        .join("\n")
    case "codeBlock": {
      const code = inlineChildrenOf(node)
        .map((child) => child.text ?? "")
        .join("")
      const fence = fenceFor(code, 3)
      const language = attr(node, "language").replace(/[^\w+#.-]/g, "")
      return `${fence}${language}\n${code}\n${fence}`
    }
    case "blockquote":
      return prefixed(blockNodes(node, context), "> ", "> ").replace(
        /^$/gm,
        ">",
      )
    case "panel":
      return prefixed(
        `${jiraLine(attr(node, "panelType") || "note")}: ${blockNodes(node, context)}`,
        "> ",
        "> ",
      ).replace(/^$/gm, ">")
    case "expand":
    case "nestedExpand": {
      const title = attr(node, "title")
      return [
        title ? `**${jiraInline(title)}**` : "",
        blockNodes(node, context),
      ]
        .filter(Boolean)
        .join("\n\n")
    }
    case "rule":
      return "---"
    case "table":
      return tableText(node, context)
    case "blockCard":
    case "embedCard":
      return cardText(node)
    case "mediaSingle":
    case "mediaGroup":
      return childrenOf(node)
        .map((child) =>
          child.type === "media"
            ? mediaText(child, context)
            : inlineNodes(child, context),
        )
        .join("\n\n")
    case "extension":
      return attr(node, "text")
        ? jiraInline(attr(node, "text"))
        : "\\[Jira macro\\]"
    default:
      return childrenOf(node).some((child) => BLOCK_TYPES.has(child.type))
        ? blockNodes(node, context)
        : inlineNode(node, context)
  }
}

function blockNodes(
  node: AdfNode,
  context: Context,
  separator = "\n\n",
): string {
  if (context.depth > MAX_DEPTH) return ""
  const inner = { ...context, depth: context.depth + 1 }
  return childrenOf(node)
    .map((child) => blockNode(child, inner))
    .filter(Boolean)
    .join(separator)
}

/** True for an ADF document, for example the value of a text field. */
export function isAdfDocument(value: unknown): boolean {
  return isNode(value) && value.type === "doc"
}

/**
 * An ADF document as Markdown. The text of people is literal: it cannot make
 * a heading, a link, or HTML. The media nodes hold an id of the Atlassian
 * media service, which the REST API does not map to an attachment, so a file
 * finds its attachment by its file name.
 */
export function adfToMarkdown(
  document: unknown,
  attachment: (filename: string) => string | null = () => null,
): string {
  if (!isNode(document)) return ""
  return blockNodes(document, { attachment, depth: 0 }).trim()
}
