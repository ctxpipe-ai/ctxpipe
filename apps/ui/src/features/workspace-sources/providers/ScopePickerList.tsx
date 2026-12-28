import type { ReactNode } from "react"

import { Skeleton, SkeletonText } from "@/components/ui/Skeleton"

/** The frame of a list to select from in a scope editor. Only it scrolls. */
export function ScopePickerList(props: { children: ReactNode }) {
  return (
    <div className="max-h-[min(280px,calc(var(--visual-viewport-height)*0.4))] min-h-0 overflow-auto rounded-md border border-border p-3">
      {props.children}
    </div>
  )
}

/** The rows of a list while its items load. `label` is for a screen reader. */
export function ScopePickerSkeleton(props: { label: string }) {
  return (
    <div className="flex flex-col gap-2" aria-busy>
      <span className="sr-only">{props.label}</span>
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
  )
}
