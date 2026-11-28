/**
 * Shared Workspace split chrome (conversation + tools panes).
 * Keep visual tokens in sync across both columns.
 *
 * Breakpoints (Tailwind defaults — prefer responsive classes over JS):
 * - `max-md` (<768px): SideNav overlay + hamburger; owning pane edge-flush
 * - `max-lg` (<1024px): single workspace column
 * - `lg:` (≥1024px): chat + tools side by side
 */

import { controlBoxClassName } from "@/components/ui/Button"

/** Outer top inset — optically aligned with SideNav header. Add `flex-1` at call sites that should grow. */
export const workspaceChromeOuterClassName =
  "flex min-h-0 min-w-0 flex-col pb-3 pt-[6.5px]"

/**
 * Active tab. It has the box of the house button, so a text tab and an icon tab
 * are 36px high (1 + 7 + 20 + 7 + 1 at text-sm), the same as a default button,
 * and an icon tab is square. The 1px border goes on all four sides. The bottom
 * border is transparent and sits on the card hairline, and the card background
 * under it hides the hairline, so the active tab joins the card. The idle tab
 * has the same box with a transparent border: a tab switch does not move the
 * tabs beside it, and all tabs share one top edge and one baseline.
 */
export const workspaceChromeTabClassName = [
  controlBoxClassName,
  "relative z-10 shrink-0",
  "rounded-t-md border-white/[0.06] border-b-transparent bg-card",
  "text-sm font-medium text-foreground",
].join(" ")

/** Idle tab. It takes the same box as the active tab. */
export const workspaceChromeTabIdleClassName = [
  controlBoxClassName,
  "shrink-0 cursor-pointer",
  "rounded-t-md border-transparent bg-transparent",
  "text-sm font-medium text-zinc-400",
  "transition-[color,background-color] hover:bg-teal-900/30 hover:text-zinc-50",
].join(" ")

/**
 * The tab row of each column. It is as high as a tab, and it sits 1px over the
 * card hairline. A control that is not a tab, such as a CTA button or a badge,
 * is in the vertical center of the row.
 */
export const workspaceChromeTabStripClassName =
  "relative z-10 -mb-px flex items-center gap-1"

export function workspaceChromeIconTabClassName(active: boolean): string {
  return active ? workspaceChromeTabClassName : workspaceChromeTabIdleClassName
}

/**
 * When the pane owns the viewport (nav overlay, `max-md`): drop side/bottom
 * inset, card radius, and those borders so the surface is edge-flush.
 */
export const workspaceChromeOuterFlushClassName = "max-md:pb-0 max-md:pr-0"

const workspaceChromeCardFlushClassName =
  "max-md:rounded-none max-md:border-x-0 max-md:border-b-0"

export const workspaceChromeCardClassName = [
  "relative flex min-h-0 flex-1 flex-col overflow-hidden",
  "rounded-md rounded-tl-none border border-white/[0.06]",
  "bg-card text-card-foreground",
  workspaceChromeCardFlushClassName,
].join(" ")

/** Tools pane card. Top-left radius is restored unless Files leads the strip. */
export const workspaceChromeCardPaneClassName = [
  "relative flex min-h-0 flex-1 flex-col overflow-hidden",
  "rounded-md border border-white/[0.06]",
  "bg-card text-card-foreground",
  workspaceChromeCardFlushClassName,
].join(" ")

/**
 * Conversation column beside the tools pane. Maximize collapses it at once,
 * with no transition (large layout does not animate; see DESIGN.md Motion).
 * The caller also sets `inert` while it is collapsed.
 */
export function workspaceChatColumnClassName(input: {
  maximized: boolean
  paneOpen: boolean
}): string {
  return [
    "flex h-full min-h-0 min-w-0 flex-1",
    input.maximized
      ? "grow-0 overflow-hidden opacity-0"
      : input.paneOpen
        ? "max-lg:hidden"
        : "",
  ].join(" ")
}
