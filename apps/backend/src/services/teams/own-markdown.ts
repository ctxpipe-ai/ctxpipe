import { randomUUID } from "node:crypto"

import {
  inert,
  isParseable,
  type MarkdownNode,
  nodesOf,
  parsed,
} from "../connectors/customer-text.js"

/**
 * The targets of the links and images that the converter makes. The Markdown
 * holds a mark in place of each target until the check. The mark is random, so
 * no person can type it, also not to reach the same target as a real link.
 */
export function ownTargets() {
  const nonce = `own${randomUUID().replaceAll("-", "")}n`
  const targets: string[] = []
  return {
    /** The mark for a target. */
    add: (target: string) => `${nonce}${targets.push(target) - 1}e`,
    has: (url: string) => url.startsWith(nonce),
    /** The text with the targets in place of their marks. */
    fill: (text: string, form: (target: string) => string = (t) => t) =>
      text.replace(new RegExp(`${nonce}(\\d+)e`, "g"), (_, index) =>
        form(targets[Number(index)] ?? ""),
      ),
  }
}
type Own = Pick<ReturnType<typeof ownTargets>, "has" | "fill">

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

const areOwn = (trees: MarkdownNode[], own: Pick<Own, "has">) =>
  trees.every((tree) =>
    [...nodesOf(tree)].every(({ type, url = "", children }) => {
      if (type === "image") return own.has(url)
      if (type !== "link")
        return !/^(?:html|definition|footnote|imageRef|linkRef)/.test(type)
      const text = children?.length === 1 ? children[0]?.value : undefined
      return own.has(url) || url === text || url === `http://${text}`
    }),
  )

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

/** Whether no part of a text is a live image, a live link or HTML. */
export function isPlainText(text: string): boolean {
  const trees = treesOf(text)
  return trees !== null && areOwn(trees, { has: () => false })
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
 * The Markdown, or all of it as plain text: when it has a live image or link
 * that the converter did not make, or when a reader sees something that
 * `redact` removes. The parsers read the text as a viewer does, so this does
 * not depend on which sign a person typed, or where. A URL in the text is a
 * link to itself, and that is allowed: it shows its own target. An address can
 * have a part in bold, so only the visible text shows it.
 */
export function ownMarkdown(
  markdown: string,
  own: Own,
  redact: (text: string) => string,
): string {
  const trees = treesOf(markdown)
  const [, github] = trees ?? []
  if (!trees || !github)
    return own.fill(inert(redact(withoutMarks(markdown))), inert)
  const text = visibleTextOf(github)
  const redacted = redact(text)
  if (redacted !== text) return inert(redacted)
  return areOwn(trees, own)
    ? own.fill(markdown)
    : own.fill(inert(markdown), inert)
}
