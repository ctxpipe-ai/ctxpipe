import Link from "fumadocs-core/link"
import { ChevronDown } from "fumadocs-ui/internal/icons"
import defaultMdxComponents from "fumadocs-ui/mdx"
import type { ComponentType, ReactNode } from "react"

import { type ChangelogEntry, formatChangelogDate } from "@/lib/changelog"
import type { ChangelogKind } from "@/lib/rehype-changelog-sections"

// The styles are the `changelog-*` classes in app/global.css: the docs app
// has no Tailwind build step, so only the classes of fumadocs-ui exist.

const kinds: Record<
  ChangelogKind,
  { label: string; one: string; many: string }
> = {
  Features: { label: "Feature", one: "feature", many: "features" },
  Improvements: {
    label: "Improvement",
    one: "improvement",
    many: "improvements",
  },
  Fixes: { label: "Fix", one: "fix", many: "fixes" },
}

/**
 * One kind section of an entry body. rehypeChangelogSections makes the
 * `<section>` and gives it the kind and the item count.
 */
function KindSection({
  "data-kind": kindName,
  "data-count": countText,
  children,
}: {
  "data-kind"?: ChangelogKind
  // MDX writes each attribute as a string: "13".
  "data-count"?: string
  children?: ReactNode
}) {
  const kind = kindName ? kinds[kindName] : undefined
  // The text of an entry outside its kinds.
  if (!kind) return <div className="prose changelog-text">{children}</div>
  const count = Number(countText)

  const heading = (
    <>
      <span className="changelog-kind" data-tone={kind.one}>
        <span aria-hidden className="changelog-kind-dot" />
        {kind.label}
      </span>
      <span>
        {count} {count === 1 ? kind.one : kind.many}
      </span>
    </>
  )
  const body = <div className="prose changelog-section-body">{children}</div>

  // An Improvements or Fixes section with more than 8 items opens on a click.
  if (kindName !== "Features" && count > 8) {
    return (
      <details className="changelog-section">
        <summary className="changelog-section-heading">
          {heading}
          <ChevronDown className="changelog-chevron" />
        </summary>
        {body}
      </details>
    )
  }
  return (
    <section className="changelog-section">
      <div className="changelog-section-heading">{heading}</div>
      {body}
    </section>
  )
}

type MdxBody = ComponentType<{
  components?: Record<string, ComponentType<never>>
}>

function ChangelogItem({
  entry,
  headingLevel,
}: {
  entry: ChangelogEntry
  headingLevel: "h1" | "h2"
}) {
  const Body = entry.body as MdxBody
  const Heading = headingLevel
  return (
    <li className="changelog-item">
      <span aria-hidden className="changelog-dot" />
      <div className="changelog-date">
        <time dateTime={entry.isoDate}>{formatChangelogDate(entry)}</time>
        {entry.draft ? <span className="changelog-draft">Draft</span> : null}
      </div>
      <article className="changelog-entry">
        <header className="changelog-entry-header">
          <Heading className="changelog-entry-title">
            {headingLevel === "h2" ? (
              <Link href={entry.url}>{entry.title}</Link>
            ) : (
              entry.title
            )}
          </Heading>
          <p className="changelog-entry-summary">{entry.summary}</p>
        </header>
        {entry.image ? (
          <img src={entry.image} alt="" className="changelog-entry-image" />
        ) : null}
        <Body
          components={{
            a: defaultMdxComponents.a,
            pre: defaultMdxComponents.pre,
            section: KindSection,
          }}
        />
      </article>
    </li>
  )
}

/**
 * The vertical timeline: a line down the left side, and each entry on it with
 * a dot and its date. On a wide screen, the date stays in view while its
 * entry scrolls. On a phone, the date sits above the entry.
 */
export function ChangelogTimeline({
  entries,
  headingLevel = "h2",
}: {
  entries: ChangelogEntry[]
  headingLevel?: "h1" | "h2"
}) {
  return (
    <ol className="changelog-timeline">
      {entries.map((entry) => (
        <ChangelogItem
          key={entry.isoDate}
          entry={entry}
          headingLevel={headingLevel}
        />
      ))}
    </ol>
  )
}

export function RssLink() {
  return (
    // The feed is a route handler that returns XML, not a page, so the
    // browser loads it in full; next/link would try a client navigation.
    // oxlint-disable-next-line next/no-html-link-for-pages
    <a href="/changelog/rss.xml" className="changelog-rss">
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden>
        <circle cx="5" cy="19" r="2" />
        <path d="M3 10a11 11 0 0 1 11 11h-3a8 8 0 0 0-8-8zm0-6a17 17 0 0 1 17 17h-3A14 14 0 0 0 3 7z" />
      </svg>
      RSS feed
    </a>
  )
}
