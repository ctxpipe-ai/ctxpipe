"use client"
import { IconCheck, IconMinus } from "@tabler/icons-react"
import { Children, type ReactNode } from "react"
import {
  Checkbox as AriaCheckbox,
  type CheckboxProps,
  composeRenderProps,
} from "react-aria-components"

import { focusRing } from "@/lib/react-aria-utils"
import { tv } from "@/lib/utils"

const checkboxStyles = tv({
  base: "flex gap-2 items-center group font-sans text-sm transition relative [-webkit-tap-highlight-color:transparent]",
  variants: {
    isDisabled: {
      false: "text-neutral-800 dark:text-neutral-200",
      true: "text-neutral-300 dark:text-neutral-600 forced-colors:text-[GrayText]",
    },
  },
})

const boxStyles = tv({
  extend: focusRing,
  base: "w-4.5 h-4.5 box-border shrink-0 rounded-md flex items-center justify-center border transition",
  variants: {
    isSelected: {
      false:
        "bg-white dark:bg-neutral-900 border-(--color) [--color:var(--color-neutral-400)] dark:[--color:var(--color-neutral-400)] group-pressed:[--color:var(--color-neutral-500)] dark:group-pressed:[--color:var(--color-neutral-300)]",
      true: "bg-(--color) border-(--color) [--color:var(--color-neutral-700)] group-pressed:[--color:var(--color-neutral-800)] dark:[--color:var(--color-neutral-300)] dark:group-pressed:[--color:var(--color-neutral-200)] forced-colors:[--color:Highlight]!",
    },
    isInvalid: {
      true: "[--color:var(--color-red-700)] dark:[--color:var(--color-red-600)] forced-colors:[--color:Mark]! group-pressed:[--color:var(--color-red-800)] dark:group-pressed:[--color:var(--color-red-700)]",
    },
    isDisabled: {
      true: "[--color:var(--color-neutral-200)] dark:[--color:var(--color-neutral-700)] forced-colors:[--color:GrayText]!",
    },
  },
})

const iconStyles =
  "w-3.5 h-3.5 text-white group-disabled:text-neutral-400 dark:text-neutral-900 dark:group-disabled:text-neutral-600 forced-colors:text-[HighlightText] pointer-events-none"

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

/**
 * A checkbox with its label as children: a yes or no choice in a form, or one
 * option of a `CheckboxGroup`. Use `Switch` for a setting that applies at once,
 * and `RadioGroup` when the user must choose exactly one option.
 */
export function Checkbox(props: CheckboxProps) {
  return (
    <AriaCheckbox
      {...props}
      className={composeRenderProps(props.className, (className, renderProps) =>
        checkboxStyles({ ...renderProps, className }),
      )}
    >
      {composeRenderProps(
        props.children,
        (children, { isSelected, isIndeterminate, ...renderProps }) => (
          <>
            <div
              className={boxStyles({
                isSelected: isSelected || isIndeterminate,
                ...renderProps,
              })}
            >
              {isIndeterminate ? (
                <IconMinus aria-hidden className={iconStyles} />
              ) : isSelected ? (
                <IconCheck aria-hidden className={iconStyles} />
              ) : null}
            </div>
            {/* A text label starts at its cap height, so the group label is
                `pair` above the first option. Other children stay flex items
                of the row, for their own layout (truncate, ml-auto, gap). */}
            {typeof children === "string" ? (
              <div className="min-w-0 trim-cap">{children}</div>
            ) : (
              children
            )}
          </>
        ),
      )}
    </AriaCheckbox>
  )
}
