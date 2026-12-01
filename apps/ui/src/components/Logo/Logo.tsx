import type { ImgHTMLAttributes } from "react"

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
 * logo.
 */
export function AuthLogoBadge() {
  return (
    <div className="pointer-events-none absolute top-3 left-1/2 z-10 -translate-x-1/2">
      <Logo alt="ctxpipe" className="h-16 w-16 select-none" draggable={false} />
    </div>
  )
}

/**
 * The top padding of a card under `AuthLogoBadge`: the logo and the 24 px
 * inset below it. Change it with the `top-3` of the badge.
 */
export const authLogoCardPaddingTop = "pt-21"
