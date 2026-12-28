import { isConnectorAssetCredentialUrl } from "../connectors/assets.js"

/**
 * An email address. People write addresses into issues, and Jira shows an
 * address as the name of a person with no public name. A git remote with a path
 * (`git@github.com:acme/web`) is not a person. The local part has a bounded length,
 * so the match is linear.
 */
const EMAIL =
  /(?<![\p{L}\p{N}._%+-])(?!git@[\p{L}\p{N}.-]+[:/][^\s:/])[\p{L}\p{N}._%+-]{1,64}(?:@|%40)[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63})+/gu

const WEB_URL = /https?:\/\/[^\s<>"'`\\]+/giu

/** What goes away from a text: a URL with a credential, and an address. */
function removalsOf(text: string) {
  const range = (match: RegExpExecArray, mark: string) => ({
    start: match.index,
    end: match.index + match[0].length,
    mark,
  })
  const links = Array.from(text.matchAll(WEB_URL))
    .filter(([url]) =>
      isConnectorAssetCredentialUrl(url, { includeGenericCredentials: true }),
    )
    .map((match) => range(match, "[link removed]"))
  const emails = Array.from(text.matchAll(EMAIL), (match) =>
    range(match, "[email removed]"),
  ).filter(
    (email) =>
      !links.some((link) => email.start < link.end && email.end > link.start),
  )
  return [...links, ...emails].sort((a, b) => a.start - b.start)
}

/**
 * The parts of one text with no control or format character, with no email
 * address, and with no URL that carries a credential (ADR-028). Jira splits a text at each change of its style, so an address can
 * go over more parts. Its first part gets the mark, and the others lose it.
 */
export function cleanJiraParts(values: readonly string[]): string[] {
  const parts = values.map((value) =>
    value
      .replace(/\r\n?|[\u2028\u2029]/g, "\n")
      .replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, ""),
  )
  const removals = removalsOf(parts.join(""))
  let offset = 0
  return parts.map((part) => {
    const from = offset
    const to = from + part.length
    offset = to
    let out = ""
    let at = from
    for (const { start, end, mark } of removals) {
      if (end <= from || start >= to) continue
      out += part.slice(at - from, Math.max(start, from) - from)
      if (start >= from) out += mark
      at = Math.min(end, to)
    }
    return out + part.slice(at - from)
  })
}

/** One text, clean in the same way. */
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

/** An `https:` or `http:` URL without its userinfo, or null. */
export function jiraWebUrl(value: unknown): URL | null {
  if (typeof value !== "string" || !URL.canParse(value)) return null
  const url = new URL(value)
  if (url.protocol !== "https:" && url.protocol !== "http:") return null
  url.username = ""
  url.password = ""
  return url
}

/**
 * A URL as a safe Markdown link target, or null. A URL that carries a
 * credential, for example a signed download link, is no link target.
 */
export function jiraLinkUrl(value: unknown): string | null {
  const url = jiraWebUrl(value)
  if (
    !url ||
    isConnectorAssetCredentialUrl(url.href, { includeGenericCredentials: true })
  )
    return null
  return cleanJiraText(url.href).replace(
    /[()<>\s]/g,
    (mark) =>
      `%${(mark.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(2, "0")}`,
  )
}
