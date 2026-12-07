import type { ReactNode } from "react"

import { AuthLogoCard } from "@/components/Logo/Logo"

/**
 * The panel of an OAuth step (the consent and the organization choice) and of
 * its loading state: the logo card of the sign-in page, so that the steps of
 * a connection read as one flow. The route puts it in an `AuthFrame`. The
 * panel holds block children with the `group` space, and it ends with its
 * actions.
 */
export function AuthPanel(props: {
  children: ReactNode
  /** Names the panel of a loading state, which is then a region. */
  "aria-label"?: string
}) {
  return (
    <AuthLogoCard>
      <div
        role={props["aria-label"] ? "region" : undefined}
        aria-label={props["aria-label"]}
        className="space-y-group"
      >
        {props.children}
      </div>
    </AuthLogoCard>
  )
}
