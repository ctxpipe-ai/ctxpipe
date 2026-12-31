import type { ReactNode } from "react"

import { Skeleton, SkeletonText } from "@/components/ui/Skeleton"

/**
 * The framed list of a scope editor: it scrolls when the list is long, and it
 * shows three skeleton rows while the list loads. Use it for the items that a
 * user can select in a source, with a checkbox for each item.
 */
export function ScopePickerBox(props: {
  loading: boolean
  /** What loads, for a screen reader. */
  loadingLabel: string
  /** More height, for an editor with more than one list. */
  tall?: boolean
  children: ReactNode
}) {
  const height = props.tall
    ? "max-h-[min(320px,calc(var(--visual-viewport-height)*0.45))]"
    : "max-h-[min(280px,calc(var(--visual-viewport-height)*0.4))]"
  return (
    <div
      className={`${height} min-h-0 overflow-auto rounded-md border border-border p-3`}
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
      ) : (
        props.children
      )}
    </div>
  )
}
