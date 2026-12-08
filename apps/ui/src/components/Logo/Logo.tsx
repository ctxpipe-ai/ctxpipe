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
 * The large logo at the top center of an auth card. `top-4.5` puts the ink of
 * the logo 32 px below the top edge of the card, the padding of its sides
 * (the padding of an onboarding surface). Give the card
 * `authLogoCardPaddingTop`, so that its text starts below the logo.
 */
export function AuthLogoBadge() {
  return (
    <div className="pointer-events-none absolute top-4.5 left-1/2 z-10 -translate-x-1/2">
      <Logo alt="ctxpipe" className="h-16 w-16 select-none" draggable={false} />
    </div>
  )
}

/**
 * The top padding of a card under `AuthLogoBadge`: the logo and the 32 px
 * below its ink. Change it with the `top-4.5` of the badge. `AuthLogoCard`
 * uses it; a Better Auth `AuthView` under the badge takes it as its class.
 */
export const authLogoCardPaddingTop = "pt-25"

/**
 * The top padding of a Better Auth `AuthView` card without the logo: the
 * 32 px padding of its other sides.
 */
export const authCardPaddingTop = "pt-8"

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
 * card has the 32 px padding of an onboarding surface on each side.
 */
export function AuthLogoCard(props: {
  children: ReactNode
  className?: string
}) {
  return (
    <div className="relative mx-auto w-full max-w-sm">
      <AuthLogoBadge />
      <div
        className={cn(
          "ctx-border ctx-surface px-8 pb-8 shadow-none",
          authLogoCardPaddingTop,
          props.className,
        )}
      >
        {props.children}
      </div>
    </div>
  )
}
