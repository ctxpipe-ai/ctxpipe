import { expect } from "storybook/test"

/** A spacing token by relation (styles.css, `--spacing-*`). */
export type SpacingToken = "pair" | "related" | "group" | "section"

/** The value of a spacing token in px, from the computed style of the page. */
export function spacingTokenPx(token: SpacingToken): number {
  const root = document.documentElement
  const value = getComputedStyle(root)
    .getPropertyValue(`--spacing-${token}`)
    .trim()
  const rem = Number.parseFloat(getComputedStyle(root).fontSize)
  if (value.endsWith("rem")) return Number.parseFloat(value) * rem
  if (value.endsWith("px")) return Number.parseFloat(value)
  throw new Error(`The token --spacing-${token} has no length: "${value}".`)
}

/**
 * A play check: the space from the bottom of `upper` to the top of `lower` is
 * the token, ± 1 px. With the text roles, the box of a text is its ink (cap
 * height to baseline), so this is the visible gap. Wait for
 * `document.fonts.ready` first.
 */
export function expectTokenGap(
  upper: Element,
  lower: Element,
  token: SpacingToken,
) {
  const gap =
    lower.getBoundingClientRect().top - upper.getBoundingClientRect().bottom
  expect(Math.abs(gap - spacingTokenPx(token))).toBeLessThanOrEqual(1)
}
