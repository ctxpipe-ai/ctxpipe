import type * as PageTree from "fumadocs-core/page-tree"

import { changelogEntries, formatChangelogDate } from "./changelog"
import { source } from "./source"

/** What the preview image of a page says. Slack, X, and LinkedIn show it with a link to the page. */
export interface SocialCard {
  /** The path of the page, for example `/docs/mcp/api-keys`. */
  path: string
  /** Where the page is, for example `["Self-host", "Deploy"]`. */
  section: string[]
  title: string
  description?: string
}

/** The names of the sidebar folders that hold each page, by the path of the page. */
function sectionsOf(
  nodes: PageTree.Node[],
  parents: string[] = [],
): [string, string[]][] {
  return nodes.flatMap((node): [string, string[]][] => {
    if (node.type === "page") return [[node.url, parents]]
    if (node.type !== "folder") return []
    // Each folder of these docs has a plain text name (`meta.json`).
    const section = [...parents, String(node.name)]
    return [
      ...(node.index
        ? ([[node.index.url, section]] as [string, string[]][])
        : []),
      ...sectionsOf(node.children, section),
    ]
  })
}
const sections = new Map(sectionsOf(source.pageTree.children))

export const socialCards: SocialCard[] = [
  ...source.getPages().map((page) => ({
    path: page.url,
    // The first folder and the nearest one: the line has room for two names.
    section: (sections.get(page.url) ?? []).filter(
      (_, index, all) => index === 0 || index === all.length - 1,
    ),
    title: page.data.title,
    description: page.data.description,
  })),
  {
    path: "/changelog",
    section: ["Changelog"],
    title: "What shipped in ctxpipe",
    description: "One entry each week.",
  },
  ...changelogEntries.map((entry) => ({
    path: entry.url,
    section: ["Changelog", formatChangelogDate(entry)],
    title: entry.title,
    description: entry.summary,
  })),
]

const size = { width: 1200, height: 630 }

/** The preview image of a page, for the `images` of its Open Graph data. X reads the same image. */
export function socialImage(path: string, title: string) {
  return { url: `/og${path}.png`, ...size, type: "image/png", alt: title }
}
