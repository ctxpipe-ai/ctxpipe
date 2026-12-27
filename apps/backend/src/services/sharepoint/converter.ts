import { createHash } from "node:crypto"

import { NodeHtmlMarkdown } from "node-html-markdown"

import type { SharePointSourceScope } from "../../domain/workspace-sources/providers/sharepoint.js"
import { sanitizeConnectorAssetName } from "../connectors/assets.js"
import { safeHref, withoutEmailAddresses } from "../connectors/customer-text.js"
import {
  cutMirrorText,
  imageNotCopied,
  mirrorFrontMatter as frontMatter,
  mirrorSlug,
  withoutPrivateUrls,
  withoutSignatures,
} from "../connectors/mirror-text.js"
import type { GitFileChange } from "../git/file-change.js"
import type {
  SharePointItem,
  SharePointPage,
  SharePointWebPart,
} from "./client.js"

type Site = SharePointSourceScope["sites"][number]
type Library = Site["libraries"][number]
type TextFile = GitFileChange & { content: string }

/**
 * A text with no email address, also when a URL encoded its `@`. Each text of
 * Microsoft that goes into a file, a path or a name uses this one rule.
 */
export const withoutAddresses = (text: string) =>
  withoutEmailAddresses(
    text.replace(
      /%(?:25){0,3}40(?=[\p{L}\p{M}\p{N}.-]{1,253}\.\p{L}{2})/gu,
      "@",
    ),
  )

/** The address of the site host, for a URL that must not be in a file. */
const hostUrl = (site: Pick<Site, "id">) => `https://${site.id.split(",")[0]}`

/** A part of a path. A path is public in the same way as a text. */
const slug = (text: string, fallback: string) =>
  mirrorSlug(withoutAddresses(text), fallback)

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
  withoutAddresses((text ?? "").replace(/\s+/g, " ").trim())

const label = (text: string | null | undefined) =>
  oneLine(text).replace(/[\\[\]]/g, "\\$&")

/**
 * A text with no email address, and with no URL that opens something for each
 * reader. SharePoint writes a short-lived credential as `tempauth`.
 */
const publicText = (text: string) =>
  withoutAddresses(
    withoutSignatures(
      withoutPrivateUrls(
        text.replace(
          /\[([^\][\n]{0,1000})\]\(<?mailto:[^()\s<>]{0,1000}>?\)/gi,
          "$1",
        ),
        (url) =>
          /[?&]tempauth=/i.test(url) ||
          !safeHref(url.replace(/^http:/i, "https:"), "credential-links"),
      ),
    ),
  )

const notCopied = (alt: string | null | undefined) =>
  imageNotCopied(oneLine(alt))

const cut = (text: string, url: string) =>
  cutMirrorText(text, { product: "SharePoint", url })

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
 * The image file that a web part names, or null. Another site has a grant of
 * its own, so ctxpipe does not ask for its files.
 */
function imageOf(
  siteId: string,
  source: string | null | undefined,
  ids: {
    siteid?: string | null
    webid?: string | null
    listid?: string | null
    uniqueid?: string | null
  },
): SharePointImage | null {
  const [, collection, web] = siteId.split(",")
  // An id in HTML can have braces.
  const guid = (id: string | null | undefined) =>
    (id ?? "").replace(/[{}]/g, "").toLowerCase()
  const listId = guid(ids.listid)
  const itemId = guid(ids.uniqueid)
  const [, stem = "", extension = ""] =
    /([^/]*)(\.[^./]*)$/.exec((source ?? "").split(/[?#]/)[0] ?? "") ?? []
  const name = sanitizeConnectorAssetName(
    `${withoutAddresses(stem)}${extension}`,
  )
  return guid(ids.siteid) === collection &&
    guid(ids.webid) === web &&
    /^[0-9a-f-]{36}$/.test(listId) &&
    /^[0-9a-f-]{36}$/.test(itemId) &&
    /\.(?:png|jpe?g|gif|webp)$/.test(name)
    ? { listId, itemId, path: `assets/${itemId}--${name}` }
    : null
}

/** The images of a web part that is not a text. */
function webPartImages(
  part: SharePointWebPart,
  siteId: string,
): SharePointImage[] {
  const content = part.data?.serverProcessedContent
  return (content?.customMetadata ?? []).flatMap(({ key, value }) => {
    const source = content?.imageSources?.find((image) => image.key === key)
    return (value && imageOf(siteId, source?.value, value)) ?? []
  })
}

/** Each image of a page one time. */
export function sharePointPageImages(
  page: SharePointPage,
  siteId: string,
): SharePointImage[] {
  const images = new Map<string, SharePointImage>()
  for (const part of webPartsOf(page)) {
    for (const image of webPartImages(part, siteId))
      images.set(image.path, image)
    if (part.innerHtml)
      htmlToMarkdown(part.innerHtml, page.webUrl, siteId, (image) => {
        images.set(image.path, image)
        return false
      })
  }
  return [...images.values()]
}

/** The absolute URL of a link of a page. A link can start at the host. */
function absolute(href: string, base: string): string {
  const url = href.replaceAll("&amp;", "&").trim()
  return URL.canParse(url, base) ? new URL(url, base).href : url
}

/**
 * HTML of a page as Markdown. `isCopied` gets each image whose file ctxpipe can
 * read. SharePoint writes an image in a text as a `div` with the ids of its
 * file, and not as an `img`.
 */
const htmlToMarkdown = (
  html: string,
  base: string,
  siteId: string,
  isCopied: (image: SharePointImage) => boolean,
) =>
  NodeHtmlMarkdown.translate(
    html,
    { bulletMarker: "-", codeBlockStyle: "fenced" },
    {
      img: ({ node }) => ({
        content: notCopied(node.getAttribute("alt")),
        recurse: false,
      }),
      div: ({ node }) => {
        const url = node.getAttribute("data-imageurl")
        if (!url) return {}
        const alt =
          node.getAttribute("data-captiontext") ||
          node.getAttribute("data-alttext")
        const image = imageOf(siteId, url, {
          siteid: node.getAttribute("data-siteid"),
          webid: node.getAttribute("data-webid"),
          listid: node.getAttribute("data-listid"),
          uniqueid: node.getAttribute("data-uniqueid"),
        })
        return {
          content:
            image && isCopied(image)
              ? `![${label(alt)}](${image.path})`
              : notCopied(alt),
          recurse: false,
          surroundingNewlines: 2,
        }
      },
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
  const markdown = (html: string) =>
    htmlToMarkdown(html, base, siteId, ({ path }) => copied.has(path)).trim()
  if (part.innerHtml) return markdown(part.innerHtml)
  const content = part.data?.serverProcessedContent
  const texts = (content?.searchablePlainTexts ?? []).flatMap(({ value }) =>
    oneLine(value) ? [label(value)] : [],
  )
  const html = (content?.htmlStrings ?? []).flatMap(({ value }) =>
    value ? [markdown(value)] : [],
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
  const url = publicUrl(page.webUrl.split(/[?#]/)[0]) ?? hostUrl(site)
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
  /** Its folders, from the top of the library. */
  folders: readonly SharePointItem[]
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
  /** The folders above an item, or null when one is not known. */
  const above = new Map<string, readonly SharePointItem[] | null>()
  const foldersOf = (
    id: string | null | undefined,
  ): readonly SharePointItem[] | null => {
    const path: SharePointItem[] = []
    let current = id
    let found: readonly SharePointItem[] | null | undefined
    // The path is short, and a wrong answer must not loop.
    while (current && path.length < 200) {
      found = above.get(current)
      if (found !== undefined) break
      const item = items.get(current)
      if (!item || item.deleted) break
      if (item.root) {
        found = []
        break
      }
      path.unshift(item)
      current = item.parentReference?.id
    }
    const result = found ? [...found, ...path] : null
    if (id) above.set(id, result)
    return result
  }
  return [...items.values()].flatMap((item) => {
    const folders =
      item.file && !item.deleted && foldersOf(item.parentReference?.id)
    if (!folders) return []
    const start = folderId
      ? folders.findIndex(({ id }) => id === folderId) + 1
      : 0
    if (folderId && !start) return []
    const stem = withoutAddresses(item.name).replace(/\.[^.]{1,10}$/, "")
    return [
      {
        item,
        folders,
        path: `${folders
          .slice(start)
          .map(({ name }) => `${slug(name, "folder")}/`)
          .join("")}${slug(stem, "document")}--${item.id}.md`,
      },
    ]
  })
}

/** A hash of the places of the folders that hold the documents. */
export const sharePointFoldersHash = (
  documents: readonly SharePointDocument[],
) =>
  createHash("sha256")
    .update(
      JSON.stringify(
        [
          ...new Set(
            documents.map(({ folders }) =>
              folders.map(({ id, name }) => `${id}:${name}`).join("/"),
            ),
          ),
        ].sort(),
      ),
    )
    .digest("hex")

/** Why a document has no text in the repository. */
export type NoText =
  | "too-large"
  | "no-converter"
  | "encrypted"
  | "no-text-layer"
  | "unreadable"
  | "malware"
  | "failed"

const NO_TEXT: Record<NoText, string> = {
  "too-large": "it is larger than ctxpipe reads",
  "no-converter": "ctxpipe cannot read this type of file",
  encrypted: "it has a password",
  "no-text-layer": "it has only images, for example a scan",
  unreadable: "ctxpipe could not read it",
  malware: "Microsoft found malware in it",
  failed: "the last sync could not read it. The next sync tries again",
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
    [
      input.libraryUrl,
      ...[...folders, item].map(({ name }) => encodeURIComponent(name)),
    ].join("/"),
  )
  const url =
    publicUrl(item.webUrl) ??
    location ??
    publicUrl(input.libraryUrl) ??
    hostUrl(site)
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
  content: `# Not all ${what} are here\n\nThere is more content than ctxpipe copies. See the other ${what} in SharePoint.\n`,
})
