import { IconChevronRight } from "@tabler/icons-react"
import type { ReactNode } from "react"
import {
  Button as AriaButton,
  Disclosure as AriaDisclosure,
  DisclosurePanel as AriaDisclosurePanel,
} from "react-aria-components"

import { focusVisibleClassName } from "@/lib/focus-styles"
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

const settingsPartTitle: Record<SettingsPart, string> = {
  upgrades: "Upgrades",
  sources: "Sources",
  graph: "Knowledge graph",
  repository: "Repository",
  general: "Workspace",
  danger: "Danger zone",
}

const settingsCardId = (part: SettingsPart) => `workspace-settings-${part}`

/** Moves the view and the focus to a row. */
export function jumpToSettingsCard(part: SettingsPart) {
  const card = document.getElementById(settingsCardId(part))
  if (!card) return
  scrollToPaneTop(card)
  // A plain focus also scrolls the outer boxes.
  card.focus({ preventScroll: true })
}

/** The state of a part in one or two words. */
export type SettingsState = {
  label: string
  tone: "ok" | "neutral" | "working" | "attention" | "error"
}

/** Is a row open: Workspace settings holds it for all the rows. */
export type SettingsRow = {
  isOpen: boolean
  onOpenChange: (isOpen: boolean) => void
}

const stateDot: Record<SettingsState["tone"], string> = {
  ok: "bg-teal-400",
  neutral: "bg-zinc-500",
  working: "ctx-status-pulse bg-teal-400",
  attention: "bg-amber-400",
  error: "bg-red-400",
}

/**
 * One part of the Workspace as a row: its title, what it holds, and its state
 * in a word. The user opens the row for its settings and its details. The
 * list at the top of the page holds what the user must do, so a row has no
 * warning of its own.
 */
export function SettingsCard(props: {
  part: SettingsPart
  /** What the row holds. */
  description: ReactNode
  state?: SettingsState | null
  row: SettingsRow
  children: ReactNode
  footer?: ReactNode
}) {
  const id = settingsCardId(props.part)
  const { isOpen, onOpenChange } = props.row
  return (
    <section
      id={id}
      tabIndex={-1}
      aria-labelledby={`${id}-title`}
      className="scroll-mt-4 outline-0 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-teal-400/60"
    >
      <AriaDisclosure isExpanded={isOpen} onExpandedChange={onOpenChange}>
        <h2>
          <AriaButton
            slot="trigger"
            className={cn(
              "flex w-full items-center gap-3 px-5 py-4 text-left hover:bg-foreground/[0.03]",
              focusVisibleClassName,
              // The frame of the rows clips a ring that is outside a row.
              "focus-visible:-outline-offset-2",
            )}
          >
            <IconChevronRight
              aria-hidden
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform",
                isOpen && "rotate-90",
              )}
            />
            <span className="flex min-w-0 flex-1 flex-col gap-pair">
              <span id={`${id}-title`} className="type-label text-foreground">
                {settingsPartTitle[props.part]}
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
                    stateDot[props.state.tone],
                  )}
                />
                {props.state.label}
              </span>
            ) : null}
          </AriaButton>
        </h2>
        {/* A closed row renders no content: it starts no read, and a link to
            a source finds its group when the row opens. */}
        <AriaDisclosurePanel>
          {isOpen ? (
            <>
              <div className="trim-cap px-5 pt-3 pb-5">{props.children}</div>
              {props.footer ? (
                <div className="flex items-center justify-end gap-2 border-t border-white/[0.06] p-5">
                  {props.footer}
                </div>
              ) : null}
            </>
          ) : null}
        </AriaDisclosurePanel>
      </AriaDisclosure>
    </section>
  )
}
