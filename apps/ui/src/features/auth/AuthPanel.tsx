import type { ReactNode } from "react"

import { AuthLogoCard } from "@/components/Logo/Logo"

/**
 * The page of an OAuth step (the consent and the organization choice) and of
 * its loading state, in the frame of the sign-in page: the logo card on the
 * dark page, so that the steps of a connection read as one flow. The panel
 * holds block children with the `group` space, and it ends with its actions.
 */
export function AuthPanel(props: {
  children: ReactNode
  /** Names the panel of a loading state, which is then a region. */
  "aria-label"?: string
}) {
  return (
    <main className="hero-gradient bg-zinc-950 text-foreground">
      <div className="mx-auto max-w-md px-6 py-16">
        <AuthLogoCard>
          <div
            role={props["aria-label"] ? "region" : undefined}
            aria-label={props["aria-label"]}
            className="space-y-group"
          >
            {props.children}
          </div>
        </AuthLogoCard>
      </div>
    </main>
  )
}
