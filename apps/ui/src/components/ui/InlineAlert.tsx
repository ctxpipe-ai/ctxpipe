"use client"

import {
  AlertCircleIcon,
  AlertTriangleIcon,
  CheckCircle2Icon,
} from "lucide-react"
import type { ReactNode } from "react"

type InlineAlertVariant = "error" | "warning" | "success"

/**
 * The warning look: a dark surface with a yellow border and a yellow icon
 * (product owner, 2026-11-14). A banner, an inline warning, and the list of
 * what needs the user in Workspace settings use it.
 */
export const warningSurface = "border-amber-300 bg-zinc-900 text-zinc-50"

const variantClass: Record<InlineAlertVariant, string> = {
  error: "border-red-500/40 bg-red-950/35 text-red-50",
  warning: warningSurface,
  success: "border-teal-500/40 bg-teal-950/25 text-teal-50",
}

/**
 * The icon color of an alert without a frame: the one color of the alert. A
 * framed warning uses the same yellow.
 */
const plainIconClass: Record<InlineAlertVariant, string> = {
  error: "text-red-400",
  warning: "text-amber-300",
  success: "text-teal-300",
}

/**
 * An error, warning or success message next to the content that it is about,
 * with an optional title and actions. An error gives its cause and a next
 * step. Use a toast in a `ToastStack` for a notice that waits for an action on
 * the Home page.
 */
export function InlineAlert({
  variant,
  title,
  children,
  actions,
  actionsPlacement = "below",
  framed = true,
}: {
  variant: InlineAlertVariant
  title?: string
  children: ReactNode
  actions?: ReactNode
  /**
   * `end`: the actions sit on the right of the slab, beside the text, and
   * wrap below it only when the slab is narrow. The default is below.
   */
  actionsPlacement?: "below" | "end"
  /**
   * `false`: no frame and no surface, only the colored icon, the text and the
   * actions. Use it inside a block that has its own frame (a row of Workspace
   * settings), so that the message has no second one.
   */
  framed?: boolean
}) {
  const Icon =
    variant === "error"
      ? AlertCircleIcon
      : variant === "success"
        ? CheckCircle2Icon
        : AlertTriangleIcon

  // The title and the body have the cap trim of their roles, so the space
  // between them is `pair` and the space to the actions is `related`. In a
  // frame, the space around the text is the padding.
  const text = (
    <div className="flex min-w-0 flex-col gap-pair">
      {title ? <p className="type-label">{title}</p> : null}
      <div
        className={`type-body ${
          framed ? "opacity-95" : title ? "text-muted-foreground" : ""
        }`}
      >
        {children}
      </div>
    </div>
  )

  return (
    <div
      role="alert"
      // A long URL or id wraps inside the slab.
      className={`flex gap-3 wrap-anywhere ${
        framed
          ? `rounded-md border p-4 text-sm ${variantClass[variant]}`
          : "text-foreground"
      }`}
    >
      <Icon
        // The icon centers on the first line of the trimmed text.
        className={`cap-icon text-sm ${
          framed && variant !== "warning"
            ? "opacity-90"
            : plainIconClass[variant]
        }`}
        aria-hidden
      />
      {actionsPlacement === "end" ? (
        // Without a frame, the text starts on the line of the icon.
        <div
          className={`flex min-w-0 flex-1 flex-wrap gap-x-6 gap-y-related ${
            framed ? "items-center" : "items-start"
          }`}
        >
          <div className="min-w-0 flex-1 basis-64">{text}</div>
          {actions ? (
            <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>
          ) : null}
        </div>
      ) : (
        <div className="flex min-w-0 flex-1 flex-col gap-related">
          {text}
          {actions ? (
            <div className="flex flex-wrap gap-2">{actions}</div>
          ) : null}
        </div>
      )}
    </div>
  )
}
