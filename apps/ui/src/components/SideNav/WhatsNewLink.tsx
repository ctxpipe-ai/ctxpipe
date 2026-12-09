import { IconExternalLink, IconNews } from "@tabler/icons-react"
import { useState, useSyncExternalStore } from "react"
import { Link } from "react-aria-components"

import { CHANGELOG_URL } from "@/lib/docs-url"

import {
  sideNavIconGutterClassName,
  sideNavLabelClassName,
  sideNavRowClassName,
} from "./sideNavStyles"
import { SideNavTooltip } from "./SideNavTooltip"

/** The date of the newest changelog entry that this browser opened. */
const seenEntryKey = "ctxpipe:changelogSeen:v1"

function subscribe(onChange: () => void) {
  window.addEventListener("storage", onChange)
  return () => window.removeEventListener("storage", onChange)
}

/**
 * The "What's new" row (a list item) of the side navigation. It opens the changelog of the
 * docs site in a new tab. A dot shows when the build has an entry that is
 * newer than the last one this browser opened; a click clears it. The newest
 * entry date comes from the build, so the app asks no other host. With no
 * published entry, the row is not shown.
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
  const label = hasNew ? "What's new, new entries" : "What's new"

  return (
    <li className="w-full">
      <SideNavTooltip label={label} enabled={!expanded}>
        <Link
          href={CHANGELOG_URL}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={label}
          className={sideNavRowClassName({ active: false })}
          onPress={() => {
            window.localStorage.setItem(seenEntryKey, newestEntryDate)
            setOpenedNow(true)
          }}
        >
          <span className={`relative ${sideNavIconGutterClassName}`}>
            <IconNews stroke={1.4} aria-hidden="true" />
            {hasNew && !expanded ? (
              <span
                aria-hidden
                className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-teal-400 ring-2 ring-zinc-950 max-md:hidden"
              />
            ) : null}
          </span>
          <span
            className={[
              sideNavLabelClassName(expanded),
              "inline-flex items-center gap-1 pr-2",
            ].join(" ")}
            aria-hidden={!expanded}
          >
            What&apos;s new
            <IconExternalLink
              className="size-3.5 text-zinc-500"
              aria-hidden="true"
            />
            {hasNew ? (
              <span
                aria-hidden
                className="ml-auto size-1.5 shrink-0 rounded-full bg-teal-400"
              />
            ) : null}
          </span>
        </Link>
      </SideNavTooltip>
    </li>
  )
}
