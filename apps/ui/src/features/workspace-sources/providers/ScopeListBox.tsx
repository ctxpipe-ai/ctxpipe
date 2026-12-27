import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

/**
 * The frame of the option list in a scope editor. A long list scrolls in it,
 * so the dialog stays in the viewport. `ScopeListSkeleton` goes in it while the
 * list loads.
 */
export function ScopeListBox(props: {
  /** For an editor that shows nothing else that is tall. */
  isTall?: boolean
  children: ReactNode
}) {
  return (
    <div
      className={cn(
        "min-h-0 overflow-auto rounded-md border border-border p-3",
        props.isTall
          ? "max-h-[min(320px,calc(var(--visual-viewport-height)*0.45))]"
          : "max-h-[min(280px,calc(var(--visual-viewport-height)*0.4))]",
      )}
    >
      {props.children}
    </div>
  )
}
