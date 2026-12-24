import { IconExternalLink } from "@tabler/icons-react"
import type { ReactNode } from "react"
import { Link } from "react-aria-components"

import {
  sideNavIconGutterClassName,
  sideNavLabelClassName,
  sideNavRowClassName,
} from "./sideNavStyles"
import { SideNavTooltip } from "./SideNavTooltip"

/**
 * One SideNav row that opens a page outside the app (the docs, the
 * changelog) in a new tab. An optional teal dot marks something new: it sits
 * after the label, or on the icon when the rail is collapsed.
 */
export function SideNavExternalLink({
  href,
  label,
  accessibleLabel = label,
  icon,
  expanded,
  dot = false,
  onPress,
}: {
  href: string
  label: string
  /** The name for assistive technology and the tooltip, when it says more than the label. */
  accessibleLabel?: string
  icon: ReactNode
  expanded: boolean
  dot?: boolean
  onPress?: () => void
}) {
  return (
    <SideNavTooltip label={accessibleLabel} enabled={!expanded}>
      <Link
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={accessibleLabel}
        className={sideNavRowClassName({ active: false })}
        onPress={onPress}
      >
        <span className={`relative ${sideNavIconGutterClassName}`}>
          {icon}
          {dot && !expanded ? (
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
          {label}
          <IconExternalLink
            className="size-3.5 text-zinc-500"
            aria-hidden="true"
          />
          {dot ? (
            <span
              aria-hidden
              className="ml-1 size-1.5 shrink-0 rounded-full bg-teal-400"
            />
          ) : null}
        </span>
      </Link>
    </SideNavTooltip>
  )
}
