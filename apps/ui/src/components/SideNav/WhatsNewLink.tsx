import { IconNews } from "@tabler/icons-react"

import { CHANGELOG_URL } from "@/lib/docs-url"
import { useUserPreferences } from "@/lib/user-preferences"

import { SideNavExternalLink } from "./SideNavExternalLink"

/**
 * The "What's new" row (a list item) of the side navigation. It opens the
 * changelog of the docs site in a new tab. A dot shows when the build has an
 * entry that is newer than the last one this browser opened; a click clears
 * it. The newest entry date comes from the build, so the app asks no other
 * host. With no published entry, the row is not shown.
 */
export function WhatsNewLink({
  newestEntryDate,
  expanded,
}: {
  /** The date (YYYY-MM-DD) of the newest published entry, or null. */
  newestEntryDate: string | null
  expanded: boolean
}) {
  const [{ seenChangelogEntry }, updatePreferences, isLoaded] =
    useUserPreferences()
  if (!newestEntryDate) return null

  // Before the browser storage loads (server render, hydration), no dot.
  const hasNew =
    isLoaded &&
    (seenChangelogEntry === null || seenChangelogEntry < newestEntryDate)

  return (
    <li className="w-full">
      <SideNavExternalLink
        href={CHANGELOG_URL}
        label="What's new"
        accessibleLabel={hasNew ? "What's new, new entries" : "What's new"}
        icon={<IconNews stroke={1.4} aria-hidden="true" />}
        expanded={expanded}
        dot={hasNew}
        onPress={() =>
          updatePreferences((prev) => ({
            ...prev,
            seenChangelogEntry: newestEntryDate,
          }))
        }
      />
    </li>
  )
}
