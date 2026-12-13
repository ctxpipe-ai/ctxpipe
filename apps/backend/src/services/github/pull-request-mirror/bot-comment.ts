/**
 * The deterministic pass of the bot comments of the pull request mirror
 * (CTX-2134). A bot can post a generated table on each pull request, and its
 * rows are then most of the text that an org embeds. This pass keeps the
 * signal of a bot comment (a failure, a large change, a finding, a release)
 * and reduces the rest to counts. It works on the structure of the comment,
 * not on the name of the bot, and it calls no model.
 */

/** The largest size of the kept table rows of one comment. */
const TABLE_BYTES = 2_000

/**
 * A titled block (a heading or a `<details>`) that bots add to each comment:
 * help, configuration, the list of the read files, a poem.
 */
const BOILERPLATE_TITLE =
  /^\W*(?:tips|poem|commits|(?:recent )?review details|run configuration|need help)\W*$|\b(?:finishing touches|thank you for using|files selected for processing|files skipped from review|prompt for (?:all review comments with )?ai agents|backporting merged pr|how to use)\b|🔇/i

/** A line that tells the reader how to use the bot. */
const BOILERPLATE_LINE =
  /^\W*(?:click here|learn more|latest commit:|compressed-size-action$)|\b(?:not sure what this means|learn how to get started|last reviewed commit|my source is open|i'm built with|copilot custom instructions)\b|🤖 @|^\s*--\s*$/i

/** A mark of a failure, a warning or a risk. */
const ALERT_MARK = /❌|⚠|🔴|🚨|💔|⛔|:x:|:warning:|:rotating_light:/

/** A mark or a word of a failure, a warning or a risk. */
export const ALERT =
  /❌|⚠|🔴|🚨|💔|⛔|:x:|:warning:|:rotating_light:|\b(?:fail(?:ed|ing|ures?|s)?|errors?|critical|high|severe|vulnerab\w*|timed out|missing|exceed\w*|over budget|regress\w*)\b/i

/** What a table cell with no signal holds: numbers, units, and "it passed". */
const QUIET_CELL =
  /^(?:[\s\d.,:%+\-−±<>()/~*_ø→✅✔🟢🎉🏆👏🔍ℹ️\u{1F000}-\u{1FAFF}\u{FE0F}]|\b(?:[kmg]?i?b|bytes?|m?s|µs|ns|min|removed|new file|unchanged|no change|pass(?:ed|ing)?|success(?:ful)?|ok|n\/a|none)\b)*$/iu

const UNITS: Record<string, number> = { b: 1, k: 1e3, m: 1e6, g: 1e9 }

/** The largest signed size (in bytes) and the largest signed percentage. */
function changeOf(cells: string[]): { bytes: number; percent: number } {
  const text = cells.join(" ").replaceAll("−", "-")
  const largest = (values: number[]) => Math.max(0, ...values)
  return {
    bytes: largest(
      [...text.matchAll(/[+-]\s?([\d.,]+)\s*([kmg]?)i?b\b/gi)].map(
        ([, value = "", unit = ""]) =>
          Number(value.replaceAll(",", "")) *
          (UNITS[unit.toLowerCase() || "b"] ?? 1),
      ),
    ),
    percent: largest(
      [...text.matchAll(/[+-]\s?([\d.,]+)\s*%/g)].map(([, value = ""]) =>
        Number(value.replaceAll(",", "")),
      ),
    ),
  }
}

/**
 * The items that fit in `budget`, in their order: the highest rank first,
 * then the earliest. The budget is for lines, and it goes down.
 */
export function keepWithin<T extends { text: string; rank: number }>(
  items: readonly T[],
  budget: { bytes: number },
): T[] {
  const kept = new Set<T>()
  for (const item of [...items].sort((a, b) => b.rank - a.rank)) {
    const bytes = Buffer.byteLength(item.text) + 1
    if (bytes > budget.bytes) continue
    budget.bytes -= bytes
    kept.add(item)
  }
  return items.filter((item) => kept.has(item))
}

/**
 * The rows of a table that carry signal. A row stays when it has an alert (in
 * a cell, or as the name or the column of a count that is not zero), when a
 * cell after the name has words, or when its change is large: 10 kB, or 5%
 * (of at least 1 kB when the row has a size). The largest changes stay first
 * when the rows do not fit.
 */
function reduceTable(
  lines: string[],
  budget: { bytes: number },
  withCode: (text: string) => string,
): string[] {
  const cellsOf = (line: string) =>
    line
      .replace(/^\s*\|/, "")
      .replace(/\|\s*$/, "")
      .split("|")
      .map((cell) => cell.trim())
  const head = /^[\s|:-]+$/.test(lines[1] ?? "") ? 2 : 0
  const titles = head ? cellsOf(lines[0] ?? "") : []
  const rows = lines.slice(head).map((line) => {
    const all = cellsOf(line).map((cell) =>
      cell.replace(/\b0 (?:fail\w*|errors?|critical|high|vulnerab\w*)/gi, "0"),
    )
    // The name is the first cell with words: a status mark can come before it.
    const at = all.findIndex((cell) => !QUIET_CELL.test(cell))
    const name = all[at] ?? ""
    const cells = all.filter((_, index) => index !== at)
    const { bytes, percent } = changeOf(cells)
    // A path can hold an alert word, for example `error-page.js`.
    const words = name.replace(/\S*[\uE000/._-]\S*/g, "")
    const alert =
      ALERT_MARK.test(name) ||
      cells.some((cell) => ALERT.test(cell)) ||
      (ALERT.test(words) && cells.some((cell) => /[1-9]/.test(cell))) ||
      // A coverage report has a column of the missing lines of each file.
      all.some(
        (cell, index) =>
          /[1-9]/.test(cell) &&
          ALERT.test(titles[index]?.replace(/missing/i, "") ?? ""),
      )
    const signal =
      alert ||
      bytes >= 10_000 ||
      (percent >= 5 && (!bytes || bytes >= 1_000)) ||
      /^\W*(?:all files|total)\b/i.test(name) ||
      cells.some((cell) => !QUIET_CELL.test(cell))
    // An alert before each change, then the size, then the percentage.
    const rank = (alert ? 1e15 : 0) + bytes + percent / 1e6
    return { text: withCode(line), rank, signal }
  })
  const signals = rows.filter((row) => row.signal)
  const kept = keepWithin(signals, budget)
  const quiet = rows.length - signals.length
  const cut = signals.length - kept.length
  const rest = [
    cut ? `${cut} more rows` : "",
    quiet ? `${quiet} rows with no large change` : "",
  ].filter(Boolean)
  return [
    ...(kept.length ? lines.slice(0, head) : []),
    ...kept.map((row) => row.text),
    ...(rest.length ? ["", `(${rest.join(" and ")} left out)`, ""] : []),
  ]
}

/** Text with each HTML table row on one `|` line, with no line between rows. */
const htmlRows = (text: string) =>
  text
    .replace(/<\/?(?:thead|tbody|tfoot)\b[^<>]*>/gi, "")
    .replace(
      /<tr\b[^<>]*>((?:(?!<tr\b)[\s\S])*?)<\/tr>\s*/gi,
      (_, row: string) =>
        `\n|${row.replace(/\s+/g, " ").replace(/<\/t[dh]>/gi, "|")}`,
    )
    .replace(/<\/table>/gi, "\n")

/** Prose (no code) without markup that a reader does not see. */
const plainProse = (text: string) =>
  text
    .replace(/!\[([^[\]\n]*)\]\([^()\n]*\)/g, "$1")
    .replace(/<img\b[^<>]*?\balt="([^"<>]*)"[^<>]*>/gi, "$1")
    .replace(
      /\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/g,
      (link, label, url) =>
        /\/(?:pull|issues|advisories)\//.test(url) ? link : label,
    )
    .replace(
      /<\/?(?:a|b|blockquote|br|code|details|div|em|h[1-6]|hr|i|img|li|ol|p|picture|source|span|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|tr|ul)\b[^<>]*>/gi,
      "",
    )

export function reduceBotComment(body: string): string {
  let text = body.replaceAll("\r\n", "\n")
  const code: string[] = []
  // Code stays as it is, so it leaves the text before the markup goes.
  text = text.replace(
    /<!--[\s\S]*?(?:-->|$)|```[\s\S]*?(?:```|$)|`[^`\n]+`/g,
    (match) =>
      match.startsWith("<!--") ? "" : `\uE000${code.push(match) - 1}\uE000`,
  )
  const withCode = (part: string) =>
    part.replace(/\uE000(\d+)\uE000/g, (_, index) => code[Number(index)] ?? "")
  // The innermost blocks first. A block that has no text left goes with its
  // title.
  for (let before = ""; before !== text;) {
    before = text
    text = text.replace(
      /<details\b[^<>]*>((?:(?!<details\b)[\s\S])*?)<\/details>/gi,
      (_, inner: string) => {
        const [, title = "", content = ""] =
          /^\s*(?:<summary\b[^<>]*>([\s\S]*?)<\/summary>)?([\s\S]*)$/i.exec(
            inner,
          ) ?? []
        return BOILERPLATE_TITLE.test(plainProse(title)) ||
          !plainProse(content).trim()
          ? "\n"
          : `\n\n${title.trim()}\n\n${content}\n\n`
      },
    )
  }
  const lines = plainProse(htmlRows(text)).split("\n")
  const out: string[] = []
  const budget = { bytes: TABLE_BYTES }
  let skipLevel = 0
  for (let at = 0; at < lines.length; at++) {
    const line = (lines[at] ?? "").trimEnd()
    const level = /^(#{1,6})\s/.exec(line)?.[1]?.length ?? 0
    if (level) {
      if (skipLevel && level <= skipLevel) skipLevel = 0
      if (!skipLevel && BOILERPLATE_TITLE.test(line)) skipLevel = level
    }
    if (skipLevel || (BOILERPLATE_LINE.test(line) && !ALERT.test(line)))
      continue
    if (!/^\s*\|/.test(line)) {
      out.push(line)
      continue
    }
    const table = [line]
    while (/^\s*\|/.test(lines[at + 1] ?? "")) table.push(lines[++at] ?? "")
    out.push(...reduceTable(table, budget, withCode))
  }
  const reduced = withCode(out.join("\n"))
    .replace(/\n\s*\n+/g, "\n\n")
    .trim()
  return reduced.length <= 300 && !/^\s*\||```/m.test(reduced)
    ? reduced.replace(/^#+\s*/gm, "").replace(/\s*\n\s*/g, " · ")
    : reduced
}
