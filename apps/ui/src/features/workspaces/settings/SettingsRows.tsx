import { IconChevronRight } from "@tabler/icons-react"
import { type ReactNode, useContext } from "react"
import {
  Button as AriaButton,
  DisclosureGroup,
  type DisclosureGroupProps,
  DisclosureGroupStateContext,
  DisclosureStateContext,
  Heading,
} from "react-aria-components"

import {
  Disclosure,
  DisclosurePanel,
  rowButtonStyles,
} from "@/components/ui/Disclosure"
import { scrollToPaneTop } from "@/lib/scroll-pane"
import { cn } from "@/lib/utils"

/** The parts of Workspace settings, each one a row that opens. */
export type SettingsPart =
  | "upgrades"
  | "sources"
  | "graph"
  | "repository"
  | "general"
  | "danger"

const settingsRowId = (part: SettingsPart) => `workspace-settings-${part}`

/** Moves the view and the focus to a row. */
export function jumpToSettingsRow(part: SettingsPart) {
  const row = document.getElementById(settingsRowId(part))
  if (!row) return
  scrollToPaneTop(row)
  // A plain focus also scrolls the outer boxes.
  row.focus({ preventScroll: true })
}

/** The state of a part in one or two words. */
export type SettingsState = {
  label: string
  tone: "ok" | "neutral" | "working" | "attention" | "error"
}

/**
 * The frame of the parts of Workspace settings: one row for each part, with a
 * hairline between them. Each row opens by itself, and `expandedKeys` holds
 * the open parts.
 */
export function SettingsRows(
  props: Pick<
    DisclosureGroupProps,
    "expandedKeys" | "defaultExpandedKeys" | "onExpandedChange"
  > & { children: ReactNode },
) {
  return (
    <DisclosureGroup
      {...props}
      allowsMultipleExpanded
      // The colors of `Card`. A border, not a ring: it ends on the same edge
      // as the list of what needs the user.
      className="divide-y divide-white/[0.06] overflow-hidden rounded-md border border-zinc-700/70 bg-zinc-900/60"
    />
  )
}

/**
 * One part of the Workspace as a row: its title, what it holds, and its state
 * in a word. The user opens the row for its settings and its details. The
 * list at the top of the page holds what the user must do, so a row has no
 * warning of its own. Put it in `SettingsRows`.
 */
export function SettingsRow(props: {
  part: SettingsPart
  /** What the row holds. */
  description: ReactNode
  state?: SettingsState | null
  /** The content goes to the edges of the row: it has its own space. */
  flush?: boolean
  children: ReactNode
  footer?: ReactNode
}) {
  const id = settingsRowId(props.part)
  const title: Record<SettingsPart, string> = {
    upgrades: "Upgrades",
    sources: "Sources",
    graph: "Knowledge graph",
    repository: "Repository",
    general: "Workspace",
    danger: "Danger zone",
  }
  const dot: Record<SettingsState["tone"], string> = {
    ok: "bg-teal-400",
    neutral: "bg-zinc-500",
    working: "ctx-status-pulse bg-teal-400",
    attention: "bg-amber-400",
    error: "bg-red-400",
  }
  return (
    <section
      id={id}
      tabIndex={-1}
      aria-labelledby={`${id}-title`}
      className="scroll-mt-4 outline-0 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-teal-400/60"
    >
      <Disclosure id={props.part}>
        {/* Not a `DisclosureHeader`: the row has a description, a state, and
            its chevron in front, so that all the titles share one edge. */}
        <Heading level={2}>
          <AriaButton
            slot="trigger"
            className={(renderProps) =>
              rowButtonStyles({
                ...renderProps,
                // The frame clips a ring outside a row.
                className:
                  "flex w-full items-center gap-3 px-5 py-4 text-left -outline-offset-2",
              })
            }
          >
            <IconChevronRight
              aria-hidden
              className="size-4 shrink-0 text-muted-foreground transition-transform group-data-expanded:rotate-90"
            />
            <span className="flex min-w-0 flex-1 flex-col gap-pair">
              <span id={`${id}-title`} className="type-label text-foreground">
                {title[props.part]}
              </span>
              <span className="type-meta text-muted-foreground">
                {props.description}
              </span>
            </span>
            {props.state ? (
              <span className="inline-flex max-w-2/5 shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                <span
                  aria-hidden
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    dot[props.state.tone],
                  )}
                />
                {props.state.label}
              </span>
            ) : null}
          </AriaButton>
        </Heading>
        <DisclosurePanel>
          <OpenContent>
            {/* The content starts on the edge of the titles. */}
            <div
              className={
                props.flush ? undefined : "trim-cap pt-3 pr-5 pb-5 pl-12"
              }
            >
              {props.children}
            </div>
            {props.footer ? (
              <div className="flex items-center justify-end gap-2 border-t border-white/[0.06] p-5">
                {props.footer}
              </div>
            ) : null}
          </OpenContent>
        </DisclosurePanel>
      </Disclosure>
    </section>
  )
}

/**
 * A closed row renders no content: it starts no read, and a link to a source
 * finds its group when the row opens. A disclosure in the content is not a row
 * of the group: without the reset, the group decides if it is open.
 */
function OpenContent(props: { children: ReactNode }) {
  if (!useContext(DisclosureStateContext)?.isExpanded) return null
  return (
    <DisclosureGroupStateContext value={null}>
      {props.children}
    </DisclosureGroupStateContext>
  )
}
