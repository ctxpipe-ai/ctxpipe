import type { ImgHTMLAttributes, ReactNode } from "react"

import { cn } from "@/lib/utils"

/**
 * The ctxpipe logo mark as an image. Use it where the logo needs no link; use
 * SideNavLogo in the nav and AuthLogoBadge on an auth card.
 */
export function Logo(props: ImgHTMLAttributes<HTMLImageElement>) {
  // The Vite base is "/" in the app and "./" in a Storybook build, so a
  // Storybook preview under a path prefix also loads the logo.
  return <img src={`${import.meta.env.BASE_URL}ctx_.svg`} alt="" {...props} />
}

/**
 * The large logo at the top center of an auth card. `top-3` puts the ink of
 * the logo 24 px below the top edge of the card, the padding of its sides.
 * Give the card `authLogoCardPaddingTop`, so that its text starts below the
 * logo. With `onboarding`, `top-4.5` puts the ink 32 px below the top edge,
 * for the padding of an onboarding card.
 */
export function AuthLogoBadge(props: { onboarding?: boolean }) {
  return (
    <div
      className={cn(
        "pointer-events-none absolute left-1/2 z-10 -translate-x-1/2",
        props.onboarding ? "top-4.5" : "top-3",
      )}
    >
      <Logo alt="ctxpipe" className="h-16 w-16 select-none" draggable={false} />
    </div>
  )
}

/**
 * The top padding of a card under `AuthLogoBadge`: the logo and the 24 px
 * inset below it. Change it with the `top-3` of the badge. `AuthLogoCard`
 * uses it; a Better Auth `AuthView` under the badge takes it as its class.
 */
export const authLogoCardPaddingTop = "pt-21"

/**
 * The dark page of an auth step, as on the sign-in page: one column at the top
 * center. Put an `AuthLogoCard`, or a Better Auth view under an
 * `AuthLogoBadge`, in it.
 */
export function AuthFrame(props: { children: ReactNode }) {
  return (
    <main className="hero-gradient min-h-screen bg-zinc-950 text-foreground">
      <div className="mx-auto max-w-md px-6 py-16">{props.children}</div>
    </main>
  )
}

/**
 * An auth card with the large logo at its top center, such as the device
 * approval or the invitation card. The text starts below the logo, and the
 * card has the 24 px padding on each side. An `onboarding` card has the 32 px
 * padding of an onboarding surface, and 32 px between the logo and its text.
 */
export function AuthLogoCard(props: {
  children: ReactNode
  className?: string
  onboarding?: boolean
}) {
  return (
    <div className="relative mx-auto w-full max-w-sm">
      <AuthLogoBadge onboarding={props.onboarding} />
      <div
        className={cn(
          "ctx-border ctx-surface shadow-none",
          props.onboarding
            ? "px-8 pt-25 pb-8"
            : ["px-6 pb-6", authLogoCardPaddingTop],
          props.className,
        )}
      >
        {props.children}
      </div>
    </div>
  )
}
