import slugify from "@sindresorhus/slugify"
import { stringify } from "yaml"

/*
 * The parts of a mirrored file that the connectors of Microsoft products
 * share.
 */

export const mirrorSlug = (text: string, fallback: string) =>
  slugify(text, { lowercase: true }).slice(0, 60).replace(/-+$/, "") || fallback

/** The front matter, with no line for an empty value. */
export const mirrorFrontMatter = (metadata: Record<string, unknown>) =>
  `---\n${stringify(
    Object.fromEntries(
      Object.entries(metadata).filter(([, value]) => value || value === 0),
    ),
  ).trimEnd()}\n---`

/** The start of a very long text, with a line that says where the rest is. */
export function cutMirrorText(
  text: string,
  source: { product: string; url: string },
): string {
  // About 200 pages.
  const maxChars = 500_000
  if (text.length <= maxChars) return text
  const end = text.lastIndexOf("\n", maxChars)
  return `${text.slice(0, end > 0 ? end : maxChars)}\n\n_The text is cut here, because it is very long. See all of it in ${source.product}: ${source.url}_`
}

export const imageNotCopied = (alt: string) =>
  `_Image not copied${alt.trim() ? `: ${alt.trim()}` : ""}_`

/**
 * A text without the URLs for which `isPrivate` is true. A URL can hold
 * brackets and quotes, so only the marks at its end are not part of it.
 */
export const withoutPrivateUrls = (
  text: string,
  isPrivate: (url: string) => boolean,
) =>
  text.replace(/https?:\/\/[^\s<>"]+/gi, (url) => {
    // Markdown writes `_` as `\_`, and HTML writes `&` as `&amp;`.
    if (!isPrivate(url.replaceAll("\\", "").replaceAll("&amp;", "&")))
      return url
    const marks = /(?<![)\].,;:!?*_`'~])[)\].,;:!?*_`'~]+$/.exec(url)?.[0] ?? ""
    return `[private link omitted]${marks}`
  })

/** The signature of a URL that a space cuts in two is not in a URL. */
export const withoutSignatures = (text: string) =>
  text.replace(
    /(?<![\w.-])((?:(?:x-(?:amz|goog)-)?sig(?:nature)?|access_token)=)[^\s&#<>()[\]"'`]+/gi,
    "$1removed",
  )
