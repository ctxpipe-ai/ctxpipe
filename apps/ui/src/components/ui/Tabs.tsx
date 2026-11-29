"use client"
import type {
  TabListProps,
  TabPanelProps,
  TabProps,
  TabsProps,
} from "react-aria-components"
import {
  composeRenderProps,
  Tab as RACTab,
  TabList as RACTabList,
  TabPanel as RACTabPanel,
  Tabs as RACTabs,
  SelectionIndicator,
} from "react-aria-components"
import { tv } from "tailwind-variants"

import { focusRing } from "@/lib/react-aria-utils"

const tabsStyles = tv({
  base: "flex gap-4 font-sans max-w-full",
  variants: {
    orientation: {
      horizontal: "flex-col",
      vertical: "flex-row",
    },
  },
})

/**
 * A React Aria tab set: a `TabList` of `Tab` items and a `TabPanel` for each
 * tab. Use it to change between views of one subject in place, such as the
 * panes of a Workspace. Use navigation links when each view is its own page.
 */
export function Tabs(props: TabsProps) {
  return (
    <RACTabs
      {...props}
      className={composeRenderProps(props.className, (className, renderProps) =>
        tabsStyles({ ...renderProps, className }),
      )}
    />
  )
}

// The track of the segmented control. A tab has the default control box, so
// the track is 1 + 4 + 34 + 4 + 1 = 44px at text-sm. The 4px padding gives
// room for the focus ring of a tab.
const tabListStyles = tv({
  base: "flex max-w-full p-1 rounded-md border border-transparent bg-zinc-800 overflow-x-auto overflow-y-clip [scrollbar-width:none]",
  variants: {
    orientation: {
      horizontal: "flex-row",
      vertical: "flex-col items-start",
    },
  },
})

/**
 * The track of `Tab` items of `Tabs`, a segmented control. It scrolls sideways
 * when the tabs do not fit.
 */
export function TabList<T extends object>(props: TabListProps<T>) {
  return (
    <RACTabList
      {...props}
      className={composeRenderProps(props.className, (className, renderProps) =>
        tabListStyles({ ...renderProps, className }),
      )}
    />
  )
}

// A tab has the box of the house button with no border. The track padding
// adds to the tab box, so the label sits 4px farther from the track edge than
// a button label from its button edge.
const tabProps = tv({
  extend: focusRing,
  // shrink-0 and whitespace-nowrap keep a short label on one line in a
  // narrow track. Below sm, text-xs makes the whole box smaller with the
  // label, so that three tabs fit on a phone.
  base: [
    "control border-0 shrink-0 whitespace-nowrap max-sm:text-xs group relative cursor-default rounded-md text-sm font-medium transition-colors forced-color-adjust-none [-webkit-tap-highlight-color:transparent]",
  ],
  variants: {
    isDisabled: {
      true: "text-neutral-200 dark:text-neutral-600 forced-colors:text-[GrayText] selected:text-white dark:selected:text-neutral-500 forced-colors:selected:text-[HighlightText] selected:bg-neutral-200 dark:selected:bg-neutral-600 forced-colors:selected:bg-[GrayText]",
    },
  },
})

/** One tab of a `TabList`. The selected tab has a highlight behind its label. */
export function Tab(props: TabProps) {
  return (
    <RACTab
      {...props}
      className={composeRenderProps(props.className, (className, renderProps) =>
        tabProps({ ...renderProps, className }),
      )}
    >
      {composeRenderProps(props.children, (children) => (
        <>
          {children}
          <SelectionIndicator className="absolute top-0 left-0 w-full h-full z-10 bg-white rounded-md mix-blend-difference group-disabled:bg-neutral-400 group-disabled:mix-blend-normal group-disabled:dark:bg-neutral-600 group-disabled:-z-1" />
        </>
      ))}
    </RACTab>
  )
}

const tabPanelStyles = tv({
  extend: focusRing,
  base: "flex-1 box-border p-4 text-sm text-neutral-900 dark:text-neutral-100",
})

/** The content of one tab of `Tabs`. Give it the `id` of its `Tab`. */
export function TabPanel(props: TabPanelProps) {
  return (
    <RACTabPanel
      {...props}
      className={composeRenderProps(props.className, (className, renderProps) =>
        tabPanelStyles({ ...renderProps, className }),
      )}
    />
  )
}
