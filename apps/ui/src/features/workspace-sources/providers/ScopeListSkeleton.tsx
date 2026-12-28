import { Skeleton, SkeletonText } from "@/components/ui/Skeleton"

/** The rows of a scope editor list while it loads. `label` tells what loads. */
export function ScopeListSkeleton(props: { label: string }) {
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
