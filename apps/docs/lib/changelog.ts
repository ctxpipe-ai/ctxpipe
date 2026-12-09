import { changelog } from "@/.source/server"

/**
 * The weekly entries of `content/changelog`, newest first. Local development
 * also shows a draft entry, so that a writer can see it on the timeline. A
 * production build leaves each draft off the page, the feed, the sitemap and
 * llms.txt.
 */
export const changelogEntries = changelog
  .filter(
    (entry) => process.env.NODE_ENV === "development" || entry.draft !== true,
  )
  .map((entry) => {
    // An entry's URL and its date line both come from the date in its front matter.
    const isoDate = entry.date.toISOString().slice(0, 10)
    return { ...entry, isoDate, url: `/changelog/${isoDate}` }
  })
  .sort((a, b) => b.isoDate.localeCompare(a.isoDate))

export type ChangelogEntry = (typeof changelogEntries)[number]

/** "December 7, 2026". The date has no time, so read it in UTC. */
export function formatChangelogDate(entry: ChangelogEntry) {
  return entry.date.toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  })
}
