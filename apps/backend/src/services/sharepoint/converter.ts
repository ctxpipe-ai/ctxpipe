import { createHash } from "node:crypto"

import slugify from "@sindresorhus/slugify"
import { NodeHtmlMarkdown } from "node-html-markdown"
import { stringify } from "yaml"

import type { SharePointSourceScope } from "../../domain/workspace-sources/providers/sharepoint.js"
import {
  isConnectorAssetCredentialUrl,
  sanitizeConnectorAssetName,
} from "../connectors/assets.js"
import { safeHref, withoutEmailAddresses } from "../connectors/customer-text.js"
import type { GitFileChange } from "../git/file-change.js"
import type {
  SharePointItem,
  SharePointPage,
  SharePointWebPart,
} from "./client.js"

/** The most text of one file. It is about 200 pages. */
const TEXT_MAX_CHARS = 500_000

type Site = SharePointSourceScope["sites"][number]
type Library = Site["libraries"][number]
type TextFile = GitFileChange & { content: string }

const slug = (text: string, fallback: string) =>
  slugify(text, { lowercase: true }).slice(0, 60).replace(/-+$/, "") || fallback

const siteRoot = (site: Pick<Site, "id" | "name">) =>
  `sharepoint/sites/${slug(site.name, "site")}--${site.id.split(",")[2]}/`

/**
 * The folder of the pages of a site. Each name in these folders comes from the
 * source file, so a new name in SharePoint moves nothing.
 */
export const sharePointPagesRoot = (site: Pick<Site, "id" | "name">) =>
  `${siteRoot(site)}pages/`

/**
 * The folder of a document library, or of its one selected folder. The id of a
 * library is long, so a hash names it.
 */
export function sharePointLibraryRoot(
  site: Pick<Site, "id" | "name">,
  { id, name, folder }: Library,
): string {
  const hash = createHash("sha256")
    .update(folder ? `${id}/${folder.id}` : id)
    .digest("hex")
    .slice(0, 12)
  const title = folder ? `${name} ${folder.name}` : name
  return `${siteRoot(site)}documents/${slug(title, "library")}--${hash}/`
}

const oneLine = (text: string | null | undefined) =>
  withoutEmailAddresses((text ?? "").replace(/\s+/g, " ").trim())

const label = (text: string | null | undefined) =>
  oneLine(text).replace(/[\\[\]]/g, "\\$&")

const frontMatter = (metadata: Record<string, unknown>) =>
  `---\n${stringify(
    Object.fromEntries(Object.entries(metadata).filter(([, value]) => value)),
  ).trimEnd()}\n---`

/**
 * A text with no email address, and with no URL that opens something for each
 * reader. SharePoint writes a short-lived credential as `tempauth`.
 */
const publicText = (text: string) =>
  withoutEmailAddresses(
    text
      .replace(/\[([^\][\n]{0,1000})\]\(<?mailto:[^()\s<>]{0,1000}>?\)/gi, "$1")
      .replace(/https?:\/\/[^\s<>()"']+/gi, (url) => {
        // Markdown writes `_` as `\_`, and HTML writes `&` as `&amp;`.
        const plain = url.replaceAll("\\", "").replaceAll("&amp;", "&")
        return /[?&]tempauth=/i.test(plain) ||
          isConnectorAssetCredentialUrl(plain, {
            includeGenericCredentials: true,
          })
          ? "[private link omitted]"
          : url
      }),
  )

function cut(text: string, url: string): string {
  if (text.length <= TEXT_MAX_CHARS) return text
  const end = text.lastIndexOf("\n", TEXT_MAX_CHARS)
  return `${text.slice(0, end > 0 ? end : TEXT_MAX_CHARS)}\n\n_The text is cut here, because it is very long. See all of it in SharePoint: ${url}_`
}

const notCopied = (alt: string | null | undefined) =>
  `_Image not copied${oneLine(alt) ? `: ${oneLine(alt)}` : ""}_`

/** A URL for a file, or null when it holds an email address or a credential. */
function publicUrl(url: string | null | undefined): string | null {
  if (!url) return null
  const href = safeHref(url, "credential-links")?.replaceAll("&amp;", "&")
  if (!href) return null
  try {
    const plain = decodeURIComponent(href)
    return publicText(plain) === plain ? href : null
  } catch {
    return null
  }
}

/** The path of a page from the folder of the pages. */
export const sharePointPagePath = (page: {
  id: string
  title?: string | null
  name?: string | null
}) =>
  `${slug(page.title || (page.name ?? "").replace(/\.aspx$/i, ""), "page")}--${page.id}/index.md`

/** One image of a page, and its place in the folder of the page. */
export type SharePointImage = { listId: string; itemId: string; path: string }

function webPartsOf(page: SharePointPage): SharePointWebPart[] {
  const { horizontalSections, verticalSection } = page.canvasLayout ?? {}
  return [
    ...(horizontalSections ?? []).flatMap((section) =>
      (section.columns ?? []).flatMap((column) => column.webparts ?? []),
    ),
    ...(verticalSection?.webparts ?? []),
  ]
}

/**
 * The images of one web part whose files are in the site of the page. Another
 * site has a grant of its own, so ctxpipe does not ask for its files.
 */
function webPartImages(
  part: SharePointWebPart,
  siteId: string,
): SharePointImage[] {
  const [, collection, web] = siteId.split(",")
  const content = part.data?.serverProcessedContent
  return (content?.customMetadata ?? []).flatMap(({ key, value }) => {
    const source = content?.imageSources?.find((image) => image.key === key)
    if (
      !source?.value ||
      !value?.listid ||
      !value.uniqueid ||
      value.siteid?.toLowerCase() !== collection ||
      value.webid?.toLowerCase() !== web
    )
      return []
    const listId = value.listid.toLowerCase()
    const itemId = value.uniqueid.toLowerCase()
    const name = sanitizeConnectorAssetName(source.value.split(/[?#]/)[0] ?? "")
    if (!/^[0-9a-f-]{36}$/.test(listId) || !/^[0-9a-f-]{36}$/.test(itemId))
      return []
    return /\.(?:png|jpe?g|gif|webp)$/.test(name)
      ? [{ listId, itemId, path: `assets/${itemId}--${name}` }]
      : []
  })
}

/** Each image of a page one time. */
export const sharePointPageImages = (
  page: SharePointPage,
  siteId: string,
): SharePointImage[] => [
  ...new Map(
    webPartsOf(page)
      .flatMap((part) => webPartImages(part, siteId))
      .map((image) => [image.path, image]),
  ).values(),
]

/** The absolute URL of a link of a page. A link can start at the host. */
function absolute(href: string, base: string): string {
  const url = href.replaceAll("&amp;", "&").trim()
  return URL.canParse(url, base) ? new URL(url, base).href : url
}

const htmlToMarkdown = (html: string, base: string) =>
  NodeHtmlMarkdown.translate(
    html,
    { bulletMarker: "-", codeBlockStyle: "fenced" },
    {
      img: ({ node }) => ({
        content: notCopied(node.getAttribute("alt")),
        recurse: false,
      }),
      a: ({ node }) => {
        const href = safeHref(
          absolute(node.getAttribute("href") ?? "", base),
          "credential-links",
        )
        return href ? { prefix: "[", postfix: `](${href})` } : {}
      },
    },
  )

function webPartMarkdown(
  part: SharePointWebPart,
  input: { siteId: string; base: string; copied: ReadonlySet<string> },
): string {
  const { siteId, base, copied } = input
  if (part.innerHtml) return htmlToMarkdown(part.innerHtml, base).trim()
  const content = part.data?.serverProcessedContent
  const texts = (content?.searchablePlainTexts ?? []).flatMap(({ value }) =>
    oneLine(value) ? [label(value)] : [],
  )
  const html = (content?.htmlStrings ?? []).flatMap(({ value }) =>
    value ? [htmlToMarkdown(value, base).trim()] : [],
  )
  const links = (content?.links ?? []).flatMap(({ value }) => {
    const href = value && safeHref(absolute(value, base), "credential-links")
    return href ? [`- <${href}>`] : []
  })
  const images = webPartImages(part, siteId)
  const shown = images.length
    ? images.map(({ path }) =>
        copied.has(path)
          ? `![${label(texts[0] ?? part.data?.title)}](${path})`
          : notCopied(texts[0] ?? part.data?.title),
      )
    : content?.imageSources?.length
      ? [notCopied(texts[0] ?? part.data?.title)]
      : []
  return [...shown, ...texts, ...html, [...new Set(links)].join("\n")]
    .filter(Boolean)
    .join("\n\n")
}

/**
 * The file of one page. `copied` has the paths of the images that are in the
 * repository.
 */
export function sharePointPageFile(input: {
  site: Pick<Site, "id" | "name">
  page: SharePointPage
  copied: ReadonlySet<string>
}): TextFile {
  const { site, page, copied } = input
  const title = oneLine(page.title) || oneLine(page.name) || "Untitled"
  const url =
    publicUrl(page.webUrl.split(/[?#]/)[0]) ??
    `https://${site.id.split(",")[0]}`
  const body = publicText(
    [
      ...(oneLine(page.description) ? [label(page.description)] : []),
      ...webPartsOf(page).map((part) =>
        webPartMarkdown(part, { siteId: site.id, base: page.webUrl, copied }),
      ),
    ]
      .filter(Boolean)
      .join("\n\n"),
  )
  return {
    path: `${sharePointPagesRoot(site)}${sharePointPagePath(page)}`,
    content: `${frontMatter({
      source: "sharepoint",
      type: "page",
      id: page.id,
      url,
      title,
      site: oneLine(site.name),
      lastModifiedBy: oneLine(page.lastModifiedBy?.user?.displayName),
      createdAt: page.createdDateTime,
      updatedAt: page.lastModifiedDateTime,
    })}\n\n# ${title}\n\n${cut(body, url) || "_This page has no text._"}\n`,
  }
}

/** A file of a library with its place in the tree. */
export type SharePointDocument = {
  item: SharePointItem
  /** The names of its folders, from the top of the library. */
  folders: readonly string[]
  /** From the folder of the library in the repository. */
  path: string
}

/**
 * The files of a library, or of one folder of it, or null when that folder is
 * not in the library. The delta query gives each item with the id of its
 * parent and with no path.
 */
export function sharePointDocuments(
  items: ReadonlyMap<string, SharePointItem>,
  folderId: string | undefined,
): SharePointDocument[] | null {
  if (folderId && !items.get(folderId)?.folder) return null
  /** The names of the folders above an item, or null outside the scope. */
  const above = new Map<string, readonly string[] | null>()
  const foldersOf = (
    id: string | null | undefined,
  ): readonly string[] | null => {
    const path: string[] = []
    let current = id
    let found: readonly string[] | null | undefined
    // The set of names is short, and a wrong answer must not loop.
    while (current && path.length < 200) {
      found = above.get(current)
      if (found !== undefined) break
      const item = items.get(current)
      if (!item || item.deleted) break
      if (item.root) {
        found = []
        break
      }
      path.unshift(item.name)
      current = item.parentReference?.id
    }
    const result = found ? [...found, ...path] : null
    if (id) above.set(id, result)
    return result
  }
  const isInside = (item: SharePointItem) => {
    if (!folderId) return true
    let current = item.parentReference?.id
    for (let depth = 0; current && depth < 200; depth += 1) {
      if (current === folderId) return true
      current = items.get(current)?.parentReference?.id
    }
    return false
  }
  const start = folderId ? [...(foldersOf(folderId) ?? [])].length : 0
  return [...items.values()].flatMap((item) => {
    if (!item.file || item.deleted || !isInside(item)) return []
    const folders = foldersOf(item.parentReference?.id)
    if (!folders) return []
    const stem = item.name.replace(/\.[^.]{1,10}$/, "")
    return [
      {
        item,
        folders,
        path: `${folders
          .slice(start)
          .map((name) => `${slug(name, "folder")}/`)
          .join("")}${slug(stem, "document")}--${item.id}.md`,
      },
    ]
  })
}

/** Why a document has no text in the repository. */
export type NoText =
  | "too-large"
  | "no-converter"
  | "encrypted"
  | "no-text-layer"
  | "unreadable"
  | "malware"

const NO_TEXT: Record<NoText, string> = {
  "too-large": "it is larger than ctxpipe reads",
  "no-converter": "ctxpipe cannot read this type of file",
  encrypted: "it has a password",
  "no-text-layer": "it has only images, for example a scan",
  unreadable: "ctxpipe could not read it",
  malware: "Microsoft found malware in it",
}

/** The file of one document: its text, or the reason why there is none. */
export function sharePointDocumentFile(input: {
  site: Pick<Site, "id" | "name">
  library: Library
  /** The address of the library in SharePoint. */
  libraryUrl: string
  document: SharePointDocument
  content: { text: string } | { noText: NoText }
}): TextFile {
  const { site, library, document, content } = input
  const { item, folders, path } = document
  const title = oneLine(item.name) || "Untitled"
  // The link of an Office file names it by an id. People also use the link
  // with its folders, so the file has both.
  const location = publicUrl(
    [input.libraryUrl, ...[...folders, item.name].map(encodeURIComponent)].join(
      "/",
    ),
  )
  const url = publicUrl(item.webUrl) ?? location ?? input.libraryUrl
  const body =
    "text" in content
      ? cut(publicText(content.text.replace(/\r\n?/g, "\n")).trim(), url) ||
        "_This file has no text._"
      : `_ctxpipe has no copy of the text of this file, because ${NO_TEXT[content.noText]}. Open it in SharePoint: ${url}_`
  return {
    path: `${sharePointLibraryRoot(site, library)}${path}`,
    content: `${frontMatter({
      source: "sharepoint",
      type: "document",
      id: item.id,
      url,
      location: location === url ? null : location,
      title,
      site: oneLine(site.name),
      library: oneLine(library.name),
      lastModifiedBy: oneLine(item.lastModifiedBy?.user?.displayName),
      createdAt: item.createdDateTime,
      updatedAt: item.lastModifiedDateTime,
    })}\n\n# ${title}\n\n${body}\n`,
  }
}

/** Tells where the mirror of very much content stops. */
export const sharePointLimitFile = (root: string, what: string) => ({
  path: `${root}index.md`,
  content: `# Not all ${what} are here\n\nThere is more text here than ctxpipe copies. See the older ${what} in SharePoint.\n`,
})
