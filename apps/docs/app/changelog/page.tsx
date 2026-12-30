import { DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/page"
import type { Metadata } from "next"

import { changelogEntries } from "@/lib/changelog"
import { socialImage } from "@/lib/social-cards"

import { ChangelogTimeline, RssLink } from "./changelog-timeline"

const description =
  "What shipped in ctxpipe, week by week. We update this page each week."

export const metadata: Metadata = {
  title: "Changelog - ctxpipe docs",
  description,
  alternates: {
    canonical: "/changelog",
    types: { "application/rss+xml": "/changelog/rss.xml" },
  },
  openGraph: {
    type: "website",
    url: "/changelog",
    siteName: "ctxpipe docs",
    title: "Changelog - ctxpipe docs",
    description,
    images: [socialImage("/changelog", "Changelog - ctxpipe docs")],
  },
  twitter: { card: "summary_large_image" },
}

export default function ChangelogPage() {
  return (
    <DocsPage
      full
      breadcrumb={{ enabled: false }}
      footer={{ enabled: false }}
      tableOfContent={{ enabled: false }}
    >
      <header className="changelog-header">
        <div>
          <DocsTitle>Changelog</DocsTitle>
          <DocsDescription>
            What shipped in ctxpipe. We update this page each week.
          </DocsDescription>
        </div>
        <RssLink />
      </header>
      {changelogEntries.length > 0 ? (
        <ChangelogTimeline entries={changelogEntries} />
      ) : (
        <p className="changelog-empty">
          No entries yet. The first weekly entry comes soon.
        </p>
      )}
    </DocsPage>
  )
}
