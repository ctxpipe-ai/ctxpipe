"use client"
import React from "react"
import {
  composeRenderProps,
  Toolbar as RACToolbar,
  ToggleButtonGroupContext,
  type ToolbarProps,
} from "react-aria-components"
import { tv } from "tailwind-variants"

// No gap: the padding of each house button gives the space between the icons.
const styles = tv({
  base: "flex flex-wrap",
  variants: {
    orientation: {
      horizontal: "flex-row items-center",
      vertical: "flex-col items-start",
    },
  },
})

/**
 * A row of controls about one region that the arrow keys move through, such as
 * the view options above the diff of a conversation. Use it for a group of icon
 * buttons and toggles; a single action needs no toolbar.
 */
export function Toolbar(props: ToolbarProps) {
  return (
    <ToggleButtonGroupContext.Provider
      value={{ orientation: props.orientation }}
    >
      <RACToolbar
        {...props}
        className={composeRenderProps(
          props.className,
          (className, renderProps) => styles({ ...renderProps, className }),
        )}
      />
    </ToggleButtonGroupContext.Provider>
  )
}
