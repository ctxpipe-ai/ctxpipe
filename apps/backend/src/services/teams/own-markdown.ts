import {
  inert,
  isParseable,
  type MarkdownNode,
  nodesOf,
  parsed,
} from "../connectors/customer-text.js"

type Own = { links: readonly string[]; images: readonly string[] }

const END = "The end of the text"

/** The text as CommonMark and as GFM, or null when a parser cannot read it. */
function treesOf(markdown: string): MarkdownNode[] | null {
  if (!isParseable(markdown)) return null
  const trees = [false, true].flatMap(
    (isGithub) => parsed(`${markdown}\n\n# ${END}`, isGithub) ?? [],
  )
  // A block that stays open would take this heading, and the next message.
  const isWhole = trees.every(({ children }) => {
    const end = children?.pop()
    return end?.type === "heading" && end.children?.[0]?.value === END
  })
  return trees.length === 2 && isWhole ? trees : null
}

/** The target of a link as a parser reads it: `&amp;` is `&` there. */
const targetOf = (href: string) => {
  const tree = parsed(`[x](${href})`)
  return tree && [...nodesOf(tree)].find(({ type }) => type === "link")?.url
}

function areOwn(trees: MarkdownNode[], own: Own): boolean {
  const links = new Set(own.links.map(targetOf))
  const images = new Set(own.images)
  return trees.every((tree) =>
    [...nodesOf(tree)].every(({ type, url = "", children }) => {
      if (type === "image") return images.has(url)
      if (type !== "link")
        return !/^(?:html|definition|footnote|imageRef|linkRef)/.test(type)
      const text = children?.length === 1 ? children[0]?.value : undefined
      return links.has(url) || url === text || url === `http://${text}`
    }),
  )
}

/** Without the marks of bold and struck text, which the parsers leave in. */
const withoutMarks = (text: string) => text.replace(/\*+|~~/g, "")

/** What a reader sees of each block: the parts of a line have no gap. */
const visibleTextOf = (tree: MarkdownNode) =>
  [...nodesOf(tree)]
    .filter(({ type }) => /^(?:paragraph|heading|tableCell|code)$/.test(type))
    // `nodesOf` gives the last node first.
    .reverse()
    .map((block) =>
      withoutMarks(
        [...nodesOf(block)]
          .reverse()
          .map(({ type, value }) => (type === "break" ? "\n" : (value ?? "")))
          .join(""),
      ),
    )
    .join("\n\n")

/**
 * Whether the only live images and links of a Markdown text are the ones that
 * the converter made. The parsers read the text as a viewer does, so this does
 * not depend on which sign a person typed, or where. A URL in the text is a
 * link to itself, and that is allowed: it shows its own target.
 */
export function hasOnlyOwnLinks(markdown: string, own: Own): boolean {
  const trees = treesOf(markdown)
  return trees !== null && areOwn(trees, own)
}

/** What a reader sees of the Markdown, redacted. */
export function visibleText(
  markdown: string,
  redact: (text: string) => string,
): string {
  const [, github] = treesOf(markdown) ?? []
  return redact(github ? visibleTextOf(github) : withoutMarks(markdown))
}

/**
 * The Markdown, or all of it as plain text: when a part is live by itself, or
 * when a reader sees something that `redact` removes. An address can have a
 * part in bold, so only the visible text shows it.
 */
export function ownMarkdown(
  markdown: string,
  own: Own,
  redact: (text: string) => string,
): string {
  const trees = treesOf(markdown)
  const [, github] = trees ?? []
  if (!trees || !github) return inert(redact(withoutMarks(markdown)))
  const text = visibleTextOf(github)
  const redacted = redact(text)
  if (redacted !== text) return inert(redacted)
  return areOwn(trees, own) ? markdown : inert(markdown)
}
