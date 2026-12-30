import Link from "fumadocs-core/link"
import { ChevronLeft } from "fumadocs-ui/internal/icons"
import { DocsPage } from "fumadocs-ui/page"
import type { Metadata } from "next"
import { notFound } from "next/navigation"

import { changelogEntries } from "@/lib/changelog"
import { socialImage } from "@/lib/social-cards"

import { ChangelogTimeline, RssLink } from "../changelog-timeline"

interface Props {
  params: Promise<{ date: string }>
}

function findEntry(date: string) {
  return changelogEntries.find((entry) => entry.isoDate === date)
}

export const dynamicParams = false

export function generateStaticParams() {
  return changelogEntries.map((entry) => ({ date: entry.isoDate }))
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const entry = findEntry((await params).date)
  if (!entry) notFound()
  const title = `${entry.title} - ctxpipe changelog`
  return {
    title,
    description: entry.summary,
    alternates: {
      canonical: entry.url,
      types: { "application/rss+xml": "/changelog/rss.xml" },
    },
    openGraph: {
      type: "article",
      url: entry.url,
      siteName: "ctxpipe docs",
      title,
      description: entry.summary,
      publishedTime: entry.isoDate,
      images: [entry.image ?? socialImage(entry.url, title)],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description: entry.summary,
    },
  }
}

export default async function ChangelogEntryPage({ params }: Props) {
  const entry = findEntry((await params).date)
  if (!entry) notFound()
  return (
    <DocsPage
      full
      breadcrumb={{ enabled: false }}
      footer={{ enabled: false }}
      tableOfContent={{ enabled: false }}
    >
      <nav className="changelog-header">
        <Link href="/changelog" className="changelog-back">
          <ChevronLeft />
          Changelog
        </Link>
        <RssLink />
      </nav>
      <ChangelogTimeline entries={[entry]} headingLevel="h1" />
    </DocsPage>
  )
}
