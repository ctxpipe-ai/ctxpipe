/**
 * The section names of a changelog entry. They are the kinds of a changeset
 * (ADR-020 item 7, CTX-1750), so the weekly job can group the changesets of a
 * week by kind.
 */
const changelogKinds = ["Features", "Improvements", "Fixes"] as const

export type ChangelogKind = (typeof changelogKinds)[number]

function isChangelogKind(text: string): text is ChangelogKind {
  return (changelogKinds as readonly string[]).includes(text)
}

type Node = {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, string | number | boolean | undefined>
  children?: Node[]
}

function textOf(node: Node): string {
  if (node.type === "text") return node.value ?? ""
  return (node.children ?? []).map(textOf).join("")
}

function itemCount(nodes: Node[]) {
  return nodes
    .filter((node) => node.tagName === "ul" || node.tagName === "ol")
    .flatMap((list) => list.children ?? [])
    .filter((child) => child.tagName === "li").length
}

/**
 * In an entry of content/changelog, wraps each `## Features`, `## Improvements` and `## Fixes` heading of an
 * entry, and the content up to the next heading, in a `<section>` with the
 * kind and the item count. The page renders that section with its label and
 * its count (app/changelog/changelog-timeline.tsx). The other content, before
 * the first heading and under a heading with another name, gets a `<section>`
 * with no kind, which the page renders as plain text.
 */
export function rehypeChangelogSections() {
  return (tree: Node, file: { path?: string }) => {
    // The plugin is in the global MDX options; the docs pages stay as they are.
    if (!file.path?.includes("/content/changelog/")) return
    const children: Node[] = []
    let section: Node | null = null
    const open = (properties: Node["properties"]) => {
      const next = {
        type: "element",
        tagName: "section",
        properties,
        children: [] as Node[],
      }
      children.push(next)
      return next
    }
    for (const node of tree.children ?? []) {
      // An ESM node (the exports that fumadocs-mdx adds) stays at the top level.
      // So does the line break before the first block: it must not open an
      // empty section.
      if (node.type === "mdxjsEsm" || (!section && node.type === "text")) {
        children.push(node)
        continue
      }
      const heading = node.type === "element" && node.tagName === "h2"
      const kind = heading ? textOf(node).trim() : ""
      if (isChangelogKind(kind)) {
        section = open({ dataKind: kind })
        continue
      }
      if (!section || (heading && section.properties?.dataKind))
        section = open({})
      section.children?.push(node)
    }
    for (const node of children) {
      if (node.tagName === "section" && node.properties?.dataKind)
        node.properties.dataCount = itemCount(node.children ?? [])
    }
    tree.children = children
  }
}
