import slugify from "@sindresorhus/slugify"

import {
  articleText,
  customerLine,
  customerPlainLine,
  safeHref,
} from "../connectors/customer-text.js"
import type { GitFileChange } from "../git/file-change.js"

/** A note as the list of a folder gives it, with no content. */
export type GranolaListedNote = {
  id: string
  title: string | null
  createdAt: string
  updatedAt: string
}

/** A note with its shared content. The client drops each other field. */
export type GranolaNote = GranolaListedNote & {
  url: string | null
  /** Display names. */
  attendees: string[]
  /** The folders of the note, with their parent folders. */
  folderIds: string[]
  /** The AI summary as Markdown. */
  summary: string
  links: Array<{ url: string; label: string }>
}

/**
 * The folder of one Granola folder in a Workspace source (ADR-092). The
 * sources sync gives ownership by path prefix, so each folder has its own.
 */
export function granolaFolderRoot(folderId: string): string {
  return `granola/folders/${folderId}/`
}

/**
 * The path of a note. The list gives each part of it, so the sync knows the
 * path before it reads the note.
 */
export function granolaNotePath(
  folderId: string,
  note: GranolaListedNote,
): string {
  const title = customerPlainLine(
    withoutCallLinks(emailsShown(note.title ?? "")),
    {
      maxChars: 200,
    },
  )
  const slug = slugify(title).slice(0, 80).replace(/-+$/, "") || "untitled-note"
  return `${granolaFolderRoot(folderId)}${note.createdAt.slice(0, 10)}-${slug}--${note.id}.md`
}

/**
 * Text in which an encoded `@` or `.` of a URL is the character, so that the
 * shared redaction finds the email address in the path of a URL.
 */
const emailsShown = (text: string) =>
  text
    .replace(/%(?:25){0,3}40/g, "@")
    .replace(/(@[^\s/@%]{1,200})%(?:25){0,3}2e/gi, "$1.")

/**
 * Text without the addresses that join a call, with or without a scheme. Such
 * an address is a calendar detail, and it can let a person in.
 */
const withoutCallLinks = (text: string) =>
  text.replace(
    /(?<![\w.-])(?:https?:\/\/)?(?:[\w-]{1,63}\.){0,5}(?:zoom\.us|zoom\.com|zoom\.com\.cn|zoomgov\.com|meet\.google\.com|hangouts\.google\.com|tel\.meet|meet\.app\.goo\.gl|g\.co\/meet|teams\.microsoft\.com|teams\.microsoft\.us|teams\.cloud\.microsoft|teams\.microsoftonline\.cn|teams\.live\.com|webex\.com|webex\.com\.cn|whereby\.com|appear\.in|meet\.jit\.si|8x8\.vc|chime\.aws|gotomeeting\.com|gotomeet\.me|gotomeet\.com|gotowebinar\.com|join\.me|(?:meet|app)\.goto\.com)(?::\d{1,5})?[/?#][^\s<>()[\]"]*/gi,
    "(call link)",
  )

const line = (text: string, maxChars = 1_000) =>
  customerLine(withoutCallLinks(emailsShown(text)), { maxChars })

/**
 * The https address of a link, or null when it holds a credential or an email,
 * or joins a call.
 */
function linkHref(url: string): string | null {
  const href = safeHref(emailsShown(url), "full")
  if (!href || !URL.canParse(href)) return null
  // The parsed address has no encoded character in its host.
  const parsed = new URL(href).href
  return /[^\s/@]@[^\s/@]+\.[^\s/@]/.test(href) ||
    withoutCallLinks(parsed) !== parsed
    ? null
    : href
}

/**
 * The summary as Markdown that is safe in git. An image becomes its text, a
 * link keeps only a safe https address, a link that joins a call goes away, and
 * the shared redaction removes email
 * addresses, phone numbers, and credentials. The patterns have bounds, so that
 * a text with many open brackets cannot block the worker.
 */
function summaryBody(markdown: string): string {
  const limit = 100_000
  const cut = markdown.length > limit
  const start = markdown.slice(0, limit)
  // Cut at a line end, else at a character that no address has: a space, a
  // comma, or a Chinese character. A cut in an address could hide it from the
  // redaction. Without such a character, the last part of an address goes too.
  const end = [
    start.lastIndexOf("\n"),
    start.search(/[^\w.%+@:/?#&=~-][\w.%+@:/?#&=~-]*$/u),
  ].find((index) => index > limit / 2)
  const head = !cut
    ? markdown
    : end
      ? start.slice(0, end)
      : start.replace(
          /(?:https?:\/\/[^\s/]*|[^\s@]{0,320}@[^\s@]{0,320}|[+\d()-]{1,30})$/,
          "",
        )
  const body = articleText(
    withoutCallLinks(
      emailsShown(head)
        .replace(
          /!\[([^\]\n]{0,500})\]\([^)\n]{0,2000}\)/g,
          (_image, alt: string) => `\\[Image: ${line(alt) || "image"}\\]`,
        )
        .replace(
          /(?<!\\)\[([^\]\n]{0,500})\]\(\s{0,5}<?([^\s)>]{1,2000})>?(?:\s{1,5}"[^"\n]{0,500}")?\s{0,5}\)/g,
          (_link, text: string, url: string) => {
            const href = linkHref(url)
            return href ? `[${text}](${href})` : text
          },
        ),
    ),
    "full",
  ).trim()
  return cut ? `${body}\n\n\\[The rest of this summary is in Granola.\\]` : body
}

/** The page of the note in Granola, else null. */
function granolaUrl(url: string | null): string | null {
  const href = url && linkHref(url)
  return href && /(?:^|\.)granola\.ai$/.test(new URL(href).hostname)
    ? href
    : null
}

/** The first items, to 100,000 characters. A cut list says so at its end. */
function withinLimit(items: readonly string[]): string[] {
  let size = 0
  const kept = items.filter((item) => (size += item.length) <= 100_000)
  return kept.length < items.length
    ? [...kept, "\\[The rest is in Granola.\\]"]
    : kept
}

/** The Markdown file of a note in one selected folder. */
export function granolaNoteFile(
  folder: { id: string; name: string },
  note: GranolaNote,
): GitFileChange {
  const url = granolaUrl(note.url)
  // Granola can give an email address in place of a name.
  const attendees = note.attendees
    .filter((name) => name.trim() && !name.includes("@"))
    .map((name) => line(name, 200))
  const links = new Map<string, string>()
  for (const { url: address, label } of note.links) {
    const href = linkHref(address)
    if (!href) continue
    if (!links.has(href)) links.set(href, line(label, 500) || "Link")
  }
  const frontMatter = [
    ["source", "granola"],
    ["granola_id", note.id],
    ["folder_id", folder.id],
    ...(url ? [["url", url]] : []),
    ["created_at", note.createdAt],
    ["updated_at", note.updatedAt],
  ].map(([name, value]) => `${name}: ${JSON.stringify(value)}`)
  const summary = summaryBody(note.summary)
  const people = withinLimit(attendees)
  const linkLines = withinLimit(
    [...links].map(([href, label]) => `- [${label}](${href})`),
  )
  const lines = [
    "---",
    ...frontMatter,
    "---",
    "",
    `# ${line(note.title ?? "") || "Untitled note"}`,
    "",
    `- Date: ${note.createdAt.slice(0, 10)}`,
    `- Folder: ${line(folder.name)}`,
    ...(people.length ? [`- Attendees: ${people.join(", ")}`] : []),
    "",
    ...(summary ? [summary, ""] : []),
    ...(linkLines.length ? ["## Links", "", ...linkLines, ""] : []),
  ]
  return {
    path: granolaNotePath(folder.id, note),
    content: `${lines.join("\n").trimEnd()}\n`,
  }
}
