import { fromMarkdown } from "mdast-util-from-markdown"
import { gfmFromMarkdown } from "mdast-util-gfm"
import { gfm } from "micromark-extension-gfm"

import { inert, isParseable } from "../connectors/customer-text.js"

type MarkdownNode = {
  type: string
  url?: string
  value?: string
  children?: MarkdownNode[]
}

/** The tree as CommonMark or as GFM, or null when the text is too complex. */
function treeOf(markdown: string, isGithub: boolean): MarkdownNode | null {
  try {
    return fromMarkdown(
      markdown,
      isGithub
        ? { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }
        : {},
    )
  } catch {
    return null
  }
}

function* nodesOf(tree: MarkdownNode): Generator<MarkdownNode> {
  const nodes = [tree]
  for (let node = nodes.pop(); node; node = nodes.pop()) {
    yield node
    if (node.children) nodes.push(...node.children)
  }
}

/** The target of a link as a parser reads it: `&amp;` is `&` there. */
const targetOf = (href: string) => {
  const tree = treeOf(`[x](${href})`, false)
  return tree && [...nodesOf(tree)].find(({ type }) => type === "link")?.url
}

/**
 * Whether the only live images and links of a Markdown text are the ones that
 * the converter made. The parsers read the text as a viewer does, so this does
 * not depend on which sign a person typed, or where. A URL in the text is a
 * link to itself, and that is allowed: it shows its own target.
 */
export function hasOnlyOwnLinks(
  markdown: string,
  own: { links: readonly string[]; images: readonly string[] },
): boolean {
  if (!isParseable(markdown)) return false
  const links = new Set(own.links.map(targetOf))
  const images = new Set(own.images)
  const end = "The end of the text"
  return [false, true].every((isGithub) => {
    // A block that stays open would take this heading, and the next message.
    const tree = treeOf(`${markdown}\n\n# ${end}`, isGithub)
    const last = tree?.children?.at(-1)
    if (!tree || last?.type !== "heading" || last.children?.[0]?.value !== end)
      return false
    return [...nodesOf(tree)].every(({ type, url = "", children }) => {
      if (type === "image") return images.has(url)
      if (type !== "link")
        return !/^(?:html|definition|footnote|imageRef|linkRef)/.test(type)
      const text = children?.length === 1 ? children[0]?.value : undefined
      return links.has(url) || url === text || url === `http://${text}`
    })
  })
}

/** The Markdown, or all of it as plain text when a part is live by itself. */
export const ownMarkdown = (
  markdown: string,
  own: Parameters<typeof hasOnlyOwnLinks>[1],
): string => (hasOnlyOwnLinks(markdown, own) ? markdown : inert(markdown))
