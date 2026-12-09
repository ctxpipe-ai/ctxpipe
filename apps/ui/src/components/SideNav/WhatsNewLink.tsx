import { IconNews } from "@tabler/icons-react"
import { useState, useSyncExternalStore } from "react"

import { CHANGELOG_URL } from "@/lib/docs-url"

import { SideNavExternalLink } from "./SideNavExternalLink"

/** The date of the newest changelog entry that this browser opened. */
export const seenEntryKey = "ctxpipe:changelogSeen:v1"

function subscribe(onChange: () => void) {
  window.addEventListener("storage", onChange)
  return () => window.removeEventListener("storage", onChange)
}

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
  const seenEntryDate = useSyncExternalStore(
    subscribe,
    () => window.localStorage.getItem(seenEntryKey),
    // The server cannot know what this browser saw: no dot in the first HTML.
    () => newestEntryDate,
  )
  const [openedNow, setOpenedNow] = useState(false)
  if (!newestEntryDate) return null

  const hasNew =
    !openedNow && (seenEntryDate === null || seenEntryDate < newestEntryDate)

  return (
    <li className="w-full">
      <SideNavExternalLink
        href={CHANGELOG_URL}
        label="What's new"
        accessibleLabel={hasNew ? "What's new, new entries" : "What's new"}
        icon={<IconNews stroke={1.4} aria-hidden="true" />}
        expanded={expanded}
        dot={hasNew}
        onPress={() => {
          window.localStorage.setItem(seenEntryKey, newestEntryDate)
          setOpenedNow(true)
        }}
      />
    </li>
  )
}
