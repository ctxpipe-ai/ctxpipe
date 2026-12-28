/**
 * An email address. People write addresses into issues, and Jira shows an
 * address as the name of a person with no public name. A git remote with a path
 * (`git@github.com:acme/web`) is not a person. The local part has a bounded length,
 * so the match is linear.
 */
const EMAIL =
  /(?<![\p{L}\p{N}._%+-])(?!git@[\p{L}\p{N}.-]+[:/][^\s:/])[\p{L}\p{N}._%+-]{1,64}(?:@|%40)[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63})+/gu

/**
 * The parts of one text with no control or format character, and with no email
 * address. Jira splits a text at each change of its style, so an address can
 * go over more parts. Its first part gets the mark, and the others lose it.
 */
export function cleanJiraParts(values: readonly string[]): string[] {
  const parts = values.map((value) =>
    value
      .replace(/\r\n?|[\u2028\u2029]/g, "\n")
      .replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, ""),
  )
  const emails = Array.from(parts.join("").matchAll(EMAIL), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }))
  let offset = 0
  return parts.map((part) => {
    const from = offset
    const to = from + part.length
    offset = to
    let out = ""
    let at = from
    for (const { start, end } of emails) {
      if (end <= from || start >= to) continue
      out += part.slice(at - from, Math.max(start, from) - from)
      if (start >= from) out += "[email removed]"
      at = Math.min(end, to)
    }
    return out + part.slice(at - from)
  })
}

/** One text with no control or format character, and with no email address. */
export const cleanJiraText = (value: string): string =>
  cleanJiraParts([value]).join("")

/** One clean line, at most `maxLength` characters. */
export function jiraLine(value: string, maxLength = 1_000): string {
  const chars = Array.from(cleanJiraText(value).replace(/\s+/g, " ").trim())
  return chars.length > maxLength
    ? `${chars.slice(0, maxLength).join("").trimEnd()}…`
    : chars.join("")
}

/**
 * Text as literal Markdown. An underscore inside a word stays, so that a
 * search finds `snake_case` names.
 */
export function escapeJiraText(value: string): string {
  return value
    .replace(/[\\`*[\]<>|~]/g, "\\$&")
    .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\_")
    .replace(/^([ \t]*)(#{1,6}(?=\s|$)|[+-](?=\s)|[=-]+[ \t]*$)/gm, "$1\\$2")
    .replace(/^([ \t]*\d{1,9})([.)])(?=\s)/gm, "$1\\$2")
}

/** One line of literal Markdown, for a title, a name, or a field value. */
export function jiraInline(value: string, maxLength?: number): string {
  return escapeJiraText(jiraLine(value, maxLength))
}

/**
 * An `https:` or `http:` URL as a safe Markdown link target, or null. The
 * userinfo goes away, because it can hold a password.
 */
export function jiraLinkUrl(value: unknown): string | null {
  if (typeof value !== "string" || !URL.canParse(value)) return null
  const url = new URL(value)
  if (url.protocol !== "https:" && url.protocol !== "http:") return null
  url.username = ""
  url.password = ""
  return cleanJiraText(url.href).replace(
    /[()<>\s]/g,
    (mark) =>
      `%${(mark.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(2, "0")}`,
  )
}
