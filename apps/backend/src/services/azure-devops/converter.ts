import { posix } from "node:path"

import slugify from "@sindresorhus/slugify"
import { NodeHtmlMarkdown } from "node-html-markdown"
import { stringify } from "yaml"

import { sanitizeConnectorAssetName } from "../connectors/assets.js"
import {
  markdownImageUrls,
  safeHref,
  withoutEmailAddresses,
} from "../connectors/customer-text.js"
import type { GitFileChange } from "../git/file-change.js"
import type {
  AzureDevOpsComment,
  AzureDevOpsWiki,
  AzureDevOpsWikiPage,
  AzureDevOpsWorkItem,
} from "./client.js"

/** The most text of one file. It is about 200 pages. */
const TEXT_MAX_CHARS = 500_000

const slug = (text: string, fallback: string) =>
  slugify(text, { lowercase: true }).slice(0, 60).replace(/-+$/, "") || fallback

/**
 * The folder of one project. The name comes from the source file, so a new
 * name in Azure DevOps moves nothing.
 */
const projectRoot = (
  organization: string,
  project: { id: string; name: string },
) =>
  `azure-devops/${organization}/${slug(project.name, "project")}--${project.id}/`

/** The folder of one kind of content of a project. */
export const azureDevOpsContentRoot = (
  organization: string,
  project: { id: string; name: string },
  content: "work-items" | "wiki",
) => `${projectRoot(organization, project)}${content}/`

const oneLine = (text: string) =>
  withoutEmailAddresses(
    withoutSignatures(withoutPrivateUrls(text.replace(/\s+/g, " ").trim())),
  )

/** The signature of a URL that a space cuts in two is not in a URL. */
const withoutSignatures = (text: string) =>
  text.replace(
    /(?<![\w.-])((?:(?:x-(?:amz|goog)-)?sig(?:nature)?|access_token)=)[^\s&#<>()[\]"'`]+/gi,
    "$1removed",
  )

const label = (text: string) => oneLine(text).replace(/[\\[\]]/g, "\\$&")

const workItemUrl = (organization: string, id: number | string) =>
  `https://dev.azure.com/${organization}/_workitems/edit/${id}`

const frontMatter = (metadata: Record<string, unknown>) =>
  `---\n${stringify(
    Object.fromEntries(
      Object.entries(metadata).filter(([, value]) => value || value === 0),
    ),
  ).trimEnd()}\n---`

function cut(text: string, url: string): string {
  if (text.length <= TEXT_MAX_CHARS) return text
  const end = text.lastIndexOf("\n", TEXT_MAX_CHARS)
  return `${text.slice(0, end > 0 ? end : TEXT_MAX_CHARS)}\n\n_The text is cut here, because it is very long. See all of it in Azure DevOps: ${url}_`
}

/** Rich text of a work item as Markdown. Each image stays as an image link. */
const htmlToMarkdown = (html: string) =>
  NodeHtmlMarkdown.translate(
    html,
    { bulletMarker: "-", codeBlockStyle: "fenced" },
    {
      img: ({ node }) => {
        const href = safeHref(
          node.getAttribute("src") ?? "",
          "credential-links",
        )
        const alt = label(node.getAttribute("alt") ?? "")
        return {
          content: href ? `![${alt}](${href})` : notCopied(alt),
          recurse: false,
        }
      },
      a: ({ node }) => {
        const href = safeHref(
          node.getAttribute("href") ?? "",
          "credential-links",
        )
        return href ? { prefix: "[", postfix: `](${href})` } : {}
      },
    },
  )

const notCopied = (alt: string) =>
  `_Image not copied${alt.trim() ? `: ${alt.trim()}` : ""}_`

/**
 * A text without the URLs that open something for each reader: a URL that
 * `safeHref` refuses as a link, and the download URL of an attachment. A URL
 * can hold brackets and quotes, so only the marks at its end are not part of
 * it.
 */
const withoutPrivateUrls = (text: string) =>
  text.replace(/https?:\/\/[^\s<>"]+/gi, (url) => {
    // Markdown writes `_` as `\_`, and HTML writes `&` as `&amp;`.
    const plain = url.replaceAll("\\", "").replaceAll("&amp;", "&")
    const isPrivate =
      attachmentIdOf(plain) ||
      !safeHref(plain.replace(/^http:/i, "https:"), "credential-links")
    if (!isPrivate) return url
    const marks = /(?<![)\].,;:!?*_`'~])[)\].,;:!?*_`'~]+$/.exec(url)?.[0] ?? ""
    return `[private link omitted]${marks}`
  })

/**
 * The parts of the Markdown of Azure DevOps that mean nothing outside it:
 * - `#123` links to the work item, and `@<id>` is a person;
 * - `[[_TOC_]]` and `[[_TOSP_]]` are lists that the page shows;
 * - `linkOf` gives the target of a link or an image, or null to keep only the
 *   text.
 *
 * Code stays as it is. The text is untrusted, so each pattern has a limit or
 * stops at the next mark: a long line must not start a read to its end at
 * each character.
 */
function localMarkdown(
  markdown: string,
  organization: string,
  linkOf: (url: string, isImage: boolean) => string | null,
): string {
  const converted = markdown
    .replace(/\r\n?/g, "\n")
    .replace(
      /(?<code>(?<fence>`{3,}|~{3,})[^]*?(?:\k<fence>|$)|`(?:[^`\n]|\n(?!\s)){1,1000}`)|\[\[_TO(?:C|SP)_\]\]|(?<image>!?)\[(?<text>(?:\\.|[^\][\\\n]){0,1000})\]\([ \t]*(?:<(?<angled>[^<>\n]{1,4000})>|(?<plain>[^()\s<>]{1,4000}(?:\([^()\s<>]{0,1000}\)[^()\s<>]{0,1000})?))(?:[ \t]+"[^"\n]{0,1000}")?(?:[ \t]+=\d{0,5}(?:%|x\d{0,5})?)?[ \t]*\)|(?<bare>https?:\/\/[^\s<>"]+)|(?<person>@<[0-9A-Fa-f-]{36}>)|(?<![\w&#/\\-])#(?<id>[1-9]\d{0,9})(?![\w-])/gi,
      (match, ...rest) => {
        const { code, image, text, angled, plain, bare, person, id } = rest.at(
          -1,
        ) as Record<string, string | undefined>
        const url = angled ?? plain
        if (code || bare) return withoutPrivateUrls(match)
        if (person) return "@person"
        if (id) return `[#${id}](${workItemUrl(organization, id)})`
        if (text === undefined || !url) return ""
        const target = linkOf(url.replaceAll("&amp;", "&"), Boolean(image))
        const shown = withoutPrivateUrls(text)
        if (target) return `${image}[${shown}](${target})`
        return image ? notCopied(shown) : shown
      },
    )
  return withoutEmailAddresses(withoutSignatures(converted)).trim()
}

/** The id in the URL of a file of a work item, for each form of the host. */
const attachmentIdOf = (url: string) =>
  /\/_apis\/wit\/attachments\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?=[/?#]|$)/i
    .exec(url)?.[1]
    ?.toLowerCase()

type Attachment = { id: string; name: string; size: number }

/** The large text fields that a work item file shows, with their headings. */
const TEXT_FIELDS = [
  ["System.Description", "Description"],
  ["Microsoft.VSTS.TCM.ReproSteps", "Repro steps"],
  ["Microsoft.VSTS.Common.AcceptanceCriteria", "Acceptance criteria"],
] as const

/** A field is HTML when the work item does not say that it is Markdown. */
function fieldMarkdown(
  item: AzureDevOpsWorkItem,
  field: (typeof TEXT_FIELDS)[number][0],
): string {
  const format = item.multilineFieldsFormat?.[field]
  const source = item.fields[field] ?? ""
  // The JavaScript types of Microsoft give 0 for Markdown.
  return format === 0 || String(format).toLowerCase() === "markdown"
    ? source
    : htmlToMarkdown(source)
}

const commentMarkdown = ({ text, format }: AzureDevOpsComment) =>
  format?.toLowerCase() === "markdown" ? text : htmlToMarkdown(text)

/**
 * The attached files, and the images that the texts show, each one time. A
 * link in a text to a file, or an image in code, is no attachment of this work
 * item.
 */
export function workItemAttachments(
  item: AzureDevOpsWorkItem,
  comments: readonly AzureDevOpsComment[],
): Attachment[] {
  const attachments = new Map<string, Attachment>()
  for (const relation of item.relations ?? []) {
    const id = relation.rel === "AttachedFile" && attachmentIdOf(relation.url)
    if (id)
      attachments.set(id, {
        id,
        name: relation.attributes?.name || "attachment",
        size: relation.attributes?.resourceSize ?? 0,
      })
  }
  for (const markdown of [
    ...TEXT_FIELDS.map(([field]) => fieldMarkdown(item, field)),
    ...comments.map(commentMarkdown),
  ])
    for (const url of /_apis\/wit\/attachments/i.test(markdown)
      ? // A size after the URL (`=500x250`) is not in the Markdown standard.
        markdownImageUrls(
          markdown.replace(
            /(\]\([^()\s]{1,4000})[ \t]+=[\dx%]{1,11}(?=\))/g,
            "$1",
          ),
        )
      : []) {
      const id = attachmentIdOf(url)
      if (!id || attachments.has(id)) continue
      const name = new URLSearchParams(url.split("?")[1]).get("fileName")
      attachments.set(id, { id, name: name || "image.png", size: 0 })
    }
  return [...attachments.values()]
}

/** The path of a copied attachment, from the folder of the work items. */
export const workItemAttachmentPath = (
  workItemId: number,
  attachment: Attachment,
) =>
  `assets/${workItemId}/${attachment.id}--${sanitizeConnectorAssetName(oneLine(attachment.name))}`

const linkedWorkItemId = (relation: { url: string }) =>
  /\/_apis\/wit\/workItems\/(\d+)$/i.exec(relation.url)?.[1]

/** The links of a work item: other items, pull requests, and URLs. */
function linkLines(item: AzureDevOpsWorkItem, organization: string): string[] {
  const lines = (item.relations ?? []).flatMap((relation) => {
    const id = linkedWorkItemId(relation)
    if (id)
      return [
        `- ${label(relation.attributes?.name || "Related")}: [#${id}](${workItemUrl(organization, id)})`,
      ]
    if (relation.rel === "Hyperlink") {
      const href = safeHref(relation.url, "credential-links")
      return href ? [`- Link: <${withoutEmailAddresses(href)}>`] : []
    }
    const [, kind, path = ""] =
      /^vstfs:\/\/\/(GitHub\/PullRequest|Git\/PullRequestId)\/([\w%/-]{1,300})$/i.exec(
        relation.url,
      ) ?? []
    const parts = path.replace(/%2f/gi, "/").split("/")
    const number = parts.at(-1) ?? ""
    if (!kind || !/^\d+$/.test(number)) return []
    // The link to GitHub has the id of a connection and not the repository.
    if (kind.toLowerCase().startsWith("github"))
      return [`- GitHub pull request ${number}`]
    return parts.length === 3 && parts.every((part) => /^[\w-]+$/.test(part))
      ? [
          `- [Azure Repos pull request ${number}](https://dev.azure.com/${organization}/${parts[0]}/_git/${parts[1]}/pullrequest/${number})`,
        ]
      : []
  })
  return [...new Set(lines)].sort()
}

/**
 * The file of one work item. `copied` has the ids of the attachments that are
 * in the repository.
 */
export function workItemFile(input: {
  organization: string
  root: string
  item: AzureDevOpsWorkItem
  comments: readonly AzureDevOpsComment[]
  /** From `workItemAttachments`. */
  attachments: readonly Attachment[]
  copied: ReadonlySet<string>
}): GitFileChange & { content: string } {
  const { organization, item, comments, attachments, copied } = input
  const { fields } = item
  const url = workItemUrl(organization, item.id)
  const title = oneLine(fields["System.Title"]) || "Untitled"
  const assets = new Map(
    attachments
      .filter((attachment) => copied.has(attachment.id))
      .map((attachment) => [
        attachment.id,
        workItemAttachmentPath(item.id, attachment),
      ]),
  )
  const shown = (markdown: string) =>
    localMarkdown(markdown, organization, (target) => {
      const id = attachmentIdOf(target)
      return id
        ? (assets.get(id) ?? null)
        : safeHref(target, "credential-links")
    })
  const parent = (item.relations ?? []).find(
    (relation) => relation.rel === "System.LinkTypes.Hierarchy-Reverse",
  )
  const text = (value: string | null | undefined) => oneLine(value ?? "")
  const tags = (fields["System.Tags"] ?? "")
    .split(";")
    .map(oneLine)
    .filter(Boolean)
  const metadata = {
    source: "azure-devops",
    type: "work-item",
    id: item.id,
    url,
    title,
    workItemType: text(fields["System.WorkItemType"]),
    state: text(fields["System.State"]),
    areaPath: text(fields["System.AreaPath"]),
    iterationPath: text(fields["System.IterationPath"]),
    tags: tags.length ? tags : null,
    assignee: text(fields["System.AssignedTo"]?.displayName),
    parent: parent ? Number(linkedWorkItemId(parent)) : null,
    createdAt: fields["System.CreatedDate"],
    updatedAt: fields["System.ChangedDate"],
  }
  const links = linkLines(item, organization)
  const files = attachments.map((attachment) => {
    const path = assets.get(attachment.id)
    const name = label(attachment.name)
    return path ? `- [${name}](${path})` : `- ${name} (not copied)`
  })
  const sections = [
    `# ${title}`,
    ...TEXT_FIELDS.flatMap(([field, heading]) => {
      const body = shown(fieldMarkdown(item, field))
      return body ? [`## ${heading}`, body] : []
    }),
    ...(links.length ? ["## Links", links.join("\n")] : []),
    ...(files.length ? ["## Attachments", files.join("\n")] : []),
    ...(comments.length ? ["## Comments"] : []),
    ...comments.flatMap((comment) => [
      `### ${comment.createdDate ?? ""} · ${text(comment.createdBy?.displayName) || "Unknown"}`,
      shown(commentMarkdown(comment)) || "_No text._",
    ]),
  ]
  return {
    path: `${input.root}${item.id}.md`,
    content: `${frontMatter(metadata)}\n\n${cut(sections.join("\n\n"), url)}\n`,
  }
}

/** Tells where the mirror of a very large project stops. */
export const contentLimitFile = (root: string, what: string) => ({
  path: `${root}index.md`,
  content: `# Not all ${what} are here\n\nThis project has more text than ctxpipe copies. See the other ${what} in Azure DevOps.\n`,
})

/**
 * The key of a wiki path. A link writes a space as `-`, and a real `-` as
 * `%2D`. Azure DevOps does not see the case.
 */
function wikiPathKey(path: string): string {
  const spaced = path.replace(/\.md$/i, "").replaceAll("-", " ")
  let decoded = spaced
  try {
    decoded = decodeURIComponent(spaced)
  } catch {
    // A `%` that is only a sign.
  }
  return decoded.replaceAll("-", " ").toLowerCase()
}

/**
 * The files of one wiki, in the tree of the wiki. Each page has a folder with
 * its title and its id, so a page with a new name or a new place moves with
 * its children.
 */
export function wikiFiles(input: {
  organization: string
  root: string
  project: { name: string }
  wiki: AzureDevOpsWiki
  pages: readonly AzureDevOpsWikiPage[]
}): {
  pathOf: (page: AzureDevOpsWikiPage) => string
  fileOf: (
    page: AzureDevOpsWikiPage,
    text: string,
  ) => GitFileChange & { content: string }
} {
  const { organization, wiki, pages } = input
  const wikiRoot = `${input.root}${slug(wiki.name, "wiki")}--${wiki.id}/`
  const ids = new Map(pages.map((page) => [page.path, page.id]))
  const pathOf = ({ path }: AzureDevOpsWikiPage) => {
    const titles = path.split("/").filter(Boolean)
    const folders = titles.map((title, index) => {
      const id = ids.get(`/${titles.slice(0, index + 1).join("/")}`)
      return id ? `${slug(title, "page")}--${id}` : slug(title, "page")
    })
    return `${wikiRoot}${folders.map((folder) => `${folder}/`).join("")}index.md`
  }
  const byKey = new Map(pages.map((page) => [wikiPathKey(page.path), page]))
  const urlOf = (page: AzureDevOpsWikiPage) =>
    `https://dev.azure.com/${organization}/${encodeURIComponent(input.project.name)}/_wiki/wikis/${encodeURIComponent(wiki.name)}/${page.id}`
  return {
    pathOf,
    fileOf: (page, text) => {
      const path = pathOf(page)
      const title = oneLine(page.path.split("/").at(-1) ?? "") || wiki.name
      const body = localMarkdown(text, organization, (target, isImage) => {
        // An image of a wiki is only in its Git repository (ADR-089).
        if (isImage) return null
        if (/^[a-z][a-z0-9+.-]*:/i.test(target))
          return attachmentIdOf(target)
            ? null
            : safeHref(target, "credential-links")
        if (target.startsWith("#")) return target
        const linked = byKey.get(
          wikiPathKey(
            posix.resolve(
              posix.dirname(page.path),
              target.split(/[?#]/)[0] ?? "",
            ),
          ),
        )
        return linked
          ? posix.relative(posix.dirname(path), pathOf(linked))
          : null
      })
      const url = urlOf(page)
      return {
        path,
        content: `${frontMatter({
          source: "azure-devops",
          type: "wiki-page",
          id: page.id,
          url,
          title,
          wiki: oneLine(wiki.name),
        })}\n\n# ${title}\n\n${cut(body, url) || "_This page has no text._"}\n`,
      }
    },
  }
}
