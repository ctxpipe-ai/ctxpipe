import { Children, type ReactNode } from "react"

/**
 * The label of a checkbox or a radio option. A text label gets the cap trim
 * (a flex row does not pass it down), so that the row is as high as its box
 * and the `pair` space above the first option of a group is the visible gap.
 * A label that is an element puts a text role on its own text.
 */
export function OptionLabel(props: { children: ReactNode }) {
  const parts = Children.toArray(props.children)
  const isText =
    parts.length > 0 &&
    parts.every(
      (child) => typeof child === "string" || typeof child === "number",
    )
  return isText ? (
    <span className="trim-cap">{props.children}</span>
  ) : (
    props.children
  )
}
