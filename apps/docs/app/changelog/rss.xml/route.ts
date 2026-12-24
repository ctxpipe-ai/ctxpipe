import { changelogEntries } from "@/lib/changelog"
import { docsOrigin } from "@/lib/source"

export const revalidate = false

function escapeXml(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
}

/** The changelog as RSS 2.0: one item per published entry, newest first. */
export function GET() {
  const feedUrl = `${docsOrigin}/changelog/rss.xml`
  const items = changelogEntries.map((entry) => {
    const link = `${docsOrigin}${entry.url}`
    return [
      "    <item>",
      `      <title>${escapeXml(entry.title)}</title>`,
      `      <link>${link}</link>`,
      `      <guid isPermaLink="true">${link}</guid>`,
      `      <pubDate>${entry.date.toUTCString()}</pubDate>`,
      `      <description>${escapeXml(entry.summary)}</description>`,
      "    </item>",
    ].join("\n")
  })
  const newest = changelogEntries[0]

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    "  <channel>",
    "    <title>ctxpipe changelog</title>",
    `    <link>${docsOrigin}/changelog</link>`,
    "    <description>Release notes, weekly changes and the story behind ctxpipe.</description>",
    "    <language>en-us</language>",
    `    <atom:link href="${feedUrl}" rel="self" type="application/rss+xml" />`,
    ...(newest
      ? [`    <lastBuildDate>${newest.date.toUTCString()}</lastBuildDate>`]
      : []),
    ...items,
    "  </channel>",
    "</rss>",
    "",
  ].join("\n")

  return new Response(xml, {
    headers: { "Content-Type": "application/rss+xml; charset=utf-8" },
  })
}
