"use client"
import { IconChevronRight } from "@tabler/icons-react"
import type React from "react"
import { useContext } from "react"
import type {
  DisclosurePanelProps as AriaDisclosurePanelProps,
  DisclosureProps as AriaDisclosureProps,
} from "react-aria-components"
import {
  Disclosure as AriaDisclosure,
  Button as RACButton,
  DisclosurePanel as AriaDisclosurePanel,
  composeRenderProps,
  DisclosureStateContext,
  Heading,
} from "react-aria-components"
import { tv } from "tailwind-variants"

import { composeTailwindRenderProps, focusRing } from "@/lib/react-aria-utils"

const disclosure = tv({
  base: "group min-w-50 font-sans rounded-md text-foreground",
})

/**
 * The quiet style of a row button: a raw React Aria button that is a list row,
 * a heading row, or a title, not a button face. Each caller adds only its own
 * layout classes.
 */
export const rowButtonStyles = tv({
  extend: focusRing,
  base: "cursor-default rounded-md transition enabled:hover:bg-foreground/[0.06] enabled:hover:text-foreground pressed:bg-foreground/[0.08]",
})

const chevron = tv({
  base: "w-4 h-4 text-muted-foreground transition-transform ease-in-out",
  variants: {
    isExpanded: {
      true: "transform rotate-90",
    },
    isDisabled: {
      true: "text-muted-foreground/50 forced-colors:text-[GrayText]",
    },
  },
})

interface DisclosureProps extends AriaDisclosureProps {
  children: React.ReactNode
}

/**
 * A section that the user expands and collapses: a `DisclosureHeader` and a
 * `DisclosurePanel`. Use it for detail that most users do not need at first,
 * such as the manual steps of a setup. Use `TechnicalDetail` for raw machine
 * text, such as a server error.
 */
export function Disclosure({ children, ...props }: DisclosureProps) {
  return (
    <AriaDisclosure
      {...props}
      className={composeRenderProps(props.className, (className, renderProps) =>
        disclosure({ ...renderProps, className }),
      )}
    >
      {children}
    </AriaDisclosure>
  )
}

interface DisclosureHeaderProps {
  children: React.ReactNode
  /**
   * When set, show this label on the right instead of the expand chevron. The main
   * `children` remain the control’s accessible name.
   */
  trailingPill?: string
}

/**
 * The trigger row of a `Disclosure`: its text and a chevron that turns when the
 * panel opens. `trailingPill` shows a short label in place of the chevron.
 */
export function DisclosureHeader({
  children,
  trailingPill,
}: DisclosureHeaderProps) {
  const state = useContext(DisclosureStateContext)
  if (!state) {
    return null
  }
  const { isExpanded } = state
  return (
    <Heading className="m-0 text-sm font-medium text-foreground">
      {/* A heading row, not a button face, so it is a raw React Aria button. */}
      <RACButton
        slot="trigger"
        className={(renderProps) =>
          rowButtonStyles({
            ...renderProps,
            className:
              "group flex w-full items-center justify-between gap-2 px-2 py-1.5 text-left text-sm font-medium",
          })
        }
      >
        {({ isDisabled }) => (
          <>
            <span className="min-w-0 flex-1">{children}</span>
            {trailingPill != null && trailingPill !== "" ? (
              <span
                aria-hidden
                className="shrink-0 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-muted-foreground transition group-hover:bg-foreground/[0.06] group-hover:text-foreground"
              >
                {trailingPill}
              </span>
            ) : (
              <IconChevronRight
                aria-hidden
                className={`${chevron({ isExpanded, isDisabled })} shrink-0`}
              />
            )}
          </>
        )}
      </RACButton>
    </Heading>
  )
}

interface DisclosurePanelProps extends AriaDisclosurePanelProps {
  children: React.ReactNode
}

/**
 * The content of a `Disclosure`. It shows only while the disclosure is
 * expanded.
 */
export function DisclosurePanel({ children, ...props }: DisclosurePanelProps) {
  return (
    <AriaDisclosurePanel
      {...props}
      className={composeTailwindRenderProps(
        props.className,
        "h-(--disclosure-panel-height) overflow-clip",
      )}
    >
      <div className="px-0 pt-0.5 pb-0">{children}</div>
    </AriaDisclosurePanel>
  )
}
