/**
 * Jira wiki markup (the body format of Jira Server/DC REST v2) to Markdown,
 * for the Jira → Linear-shape converter of the OrgBench store
 * (`store-to-context.ts`, ADR-075 revision 2026-12-02). A Linear mirror file
 * holds Markdown, as a team that moved from Jira to Linear has it.
 *
 * It converts the forms that the bodies of the Flink twin use: headings,
 * code and noformat blocks, quotes, lists, tables, links, user mentions,
 * images, and the inline marks. Text in a code block stays as it is. An
 * unknown macro stays as text.
 */

const FENCE = /^\{(code|noformat)(?::([^}]*))?\}(.*)$/
const FENCE_END = /\{(code|noformat)\}/

function language(params: string | undefined): string {
  if (!params) return ""
  const first = params.split("|")[0]?.trim() ?? ""
  return /^[A-Za-z0-9#+-]+$/.test(first) && !first.includes("=") ? first : ""
}

function inline(text: string): string {
  const codes: string[] = []
  const keep = (value: string) => {
    codes.push(value)
    return `\uE000${codes.length - 1}\uE001`
  }
  let out = text
    // {{monospace}} first, so that no other mark changes its text.
    .replace(/\{\{(.+?)\}\}/g, (_m, code: string) => keep(`\`${code}\``))
    .replace(/\[~([^\]]+)\]/g, "@$1")
    // [text|url] and [url]
    .replace(
      /\[([^\]|\n]+)\|((?:https?|mailto):[^\]\s]+)\]/g,
      (_m, label: string, url: string) => keep(`[${label.trim()}](${url})`),
    )
    .replace(/\[((?:https?|mailto):[^\]\s]+)\]/g, (_m, url: string) =>
      keep(`<${url}>`),
    )
    .replace(
      /!([^!\s|]+\.(?:png|jpe?g|gif|svg))(?:\|[^!]*)?!/gi,
      (_m, src: string) => keep(`![${src}](${src})`),
    )
    .replace(/(^|[\s(])\*(\S(?:[^*\n]*\S)?)\*(?=[\s).,;:!?]|$)/g, "$1**$2**")
    .replace(/(^|[\s(])_(\S(?:[^_\n]*\S)?)_(?=[\s).,;:!?]|$)/g, "$1*$2*")
    .replace(/(^|[\s(])-(\S(?:[^-\n]*\S)?)-(?=[\s).,;:!?]|$)/g, "$1~~$2~~")
    .replace(/\{color(?::[^}]*)?\}/g, "")
  out = out.replace(
    /\uE000(\d+)\uE001/g,
    (_m, index: string) => codes[Number(index)] ?? "",
  )
  return out
}

function tableRow(line: string): { header: boolean; cells: string[] } {
  const header = line.startsWith("||")
  const cells = line
    .replace(/^\|\|?/, "")
    .replace(/\|\|?\s*$/, "")
    .split(header ? "||" : "|")
    .map((cell) => inline(cell.trim()).replaceAll("|", "\\|"))
  return { header, cells }
}

export function jiraToMarkdown(markup: string | null | undefined): string {
  if (!markup) return ""
  const lines = markup.replace(/\r\n?/g, "\n").split("\n")
  const out: string[] = []
  let fence: string | null = null
  let quote = false
  let table: Array<{ header: boolean; cells: string[] }> = []
  const flushTable = () => {
    if (table.length === 0) return
    const width = Math.max(...table.map((row) => row.cells.length))
    const pad = (cells: string[]) => [
      ...cells,
      ...Array(width - cells.length).fill(""),
    ]
    const [first, ...rest] = table
    const head = first?.header ? first.cells : Array(width).fill("")
    out.push(
      `| ${pad(head).join(" | ")} |`,
      `| ${Array(width).fill("---").join(" | ")} |`,
    )
    for (const row of first?.header ? rest : table)
      out.push(`| ${pad(row.cells).join(" | ")} |`)
    table = []
  }
  for (const raw of lines) {
    if (fence !== null) {
      const end = FENCE_END.exec(raw)
      if (end) {
        const before = raw.slice(0, end.index)
        if (before.trim()) out.push(before)
        out.push("```")
        fence = null
        const after = raw.slice(end.index + end[0].length).trim()
        if (after) out.push(inline(after))
      } else out.push(raw)
      continue
    }
    const line = raw.trimEnd()
    const open = FENCE.exec(line.trim())
    if (open) {
      flushTable()
      fence = open[1] ?? "code"
      out.push(`\`\`\`${open[1] === "code" ? language(open[2]) : ""}`)
      const rest = open[3] ?? ""
      const end = FENCE_END.exec(rest)
      if (end) {
        if (rest.slice(0, end.index).trim()) out.push(rest.slice(0, end.index))
        out.push("```")
        fence = null
      } else if (rest.trim()) out.push(rest)
      continue
    }
    if (/^\{quote\}/.test(line.trim())) {
      flushTable()
      quote = !quote
      const rest = line
        .trim()
        .replace(/^\{quote\}/, "")
        .replace(/\{quote\}$/, "")
      if (rest) out.push(`> ${inline(rest)}`)
      if (line.trim().length > 7 && line.trim().endsWith("{quote}"))
        quote = false
      continue
    }
    if (/^\|/.test(line.trim())) {
      table.push(tableRow(line.trim()))
      continue
    }
    flushTable()
    let text = line
    const heading = /^\s*h([1-6])\.\s+(.*)$/.exec(text)
    const list = /^\s*([*#-]+)\s+(.*)$/.exec(text)
    if (heading)
      text = `${"#".repeat(Number(heading[1]))} ${inline(heading[2] ?? "")}`
    else if (/^\s*bq\.\s+/.test(text))
      text = `> ${inline(text.replace(/^\s*bq\.\s+/, ""))}`
    else if (/^\s*----\s*$/.test(text)) text = "---"
    else if (list && !/^-+$/.test(list[1] ?? "")) {
      const marks = list[1] ?? "*"
      const indent = "  ".repeat(marks.length - 1)
      text = `${indent}${marks.endsWith("#") ? "1." : "-"} ${inline(list[2] ?? "")}`
    } else text = inline(text)
    out.push(quote ? `> ${text}` : text)
  }
  if (fence !== null) out.push("```")
  flushTable()
  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}
