import type { ReactNode } from "react"

import { InlineAlert } from "@/components/ui/InlineAlert"
import { Skeleton, SkeletonText } from "@/components/ui/Skeleton"
import { cn } from "@/lib/utils"

/**
 * The scrolling list of a scope editor whose choices come from the provider,
 * with its loading, error and empty states. Give the checkboxes as children.
 * Use it in each scope editor that loads such a list.
 */
export function ScopePickerList(props: {
  loading: boolean
  /** What a screen reader hears while the list loads. */
  loadingLabel: string
  /** The message of a failed load. It shows in place of the list. */
  error: string | null
  /** The message of an empty list, or null when the list has items. */
  empty: ReactNode
  /** For a list that needs another height. */
  className?: string
  children: ReactNode
}) {
  if (props.error && !props.loading)
    return <InlineAlert variant="error">{props.error}</InlineAlert>
  return (
    <div
      className={cn(
        "max-h-[min(280px,calc(var(--visual-viewport-height)*0.4))] min-h-0 overflow-auto rounded-md border border-border p-3",
        props.className,
      )}
    >
      {props.loading ? (
        <div className="flex flex-col gap-2" aria-busy>
          <span className="sr-only">{props.loadingLabel}</span>
          {[0, 1, 2].map((row) => (
            <div key={row} className="flex h-5 items-center gap-2">
              <Skeleton className="size-4.5 shrink-0" />
              <SkeletonText
                className="min-w-0 flex-1 text-sm"
                boneClassName="h-3.5 w-48"
              />
            </div>
          ))}
        </div>
      ) : props.empty ? (
        <p className="type-body text-muted-foreground">{props.empty}</p>
      ) : (
        props.children
      )}
    </div>
  )
}
