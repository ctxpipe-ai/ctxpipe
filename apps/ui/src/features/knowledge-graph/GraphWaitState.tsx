/**
 * Pending graph placeholder: fetch, prepare, and lay out share this one view.
 * The bar is the one sign of the work: the title names the step.
 */
export function GraphWaitState({
  title,
  detail,
  counts,
  progress,
}: {
  title: string
  /** A sentence under the title. */
  detail?: string
  /** The node and edge counts under the title, in mono (DESIGN.md). */
  counts?: string
  /** 0–100. Omit for an indeterminate bar. */
  progress?: number
}) {
  const isDeterminate = progress != null
  const clamped = isDeterminate ? Math.min(100, Math.max(0, progress)) : 0

  return (
    // One column with the width of the bar: the title, the text and the bar
    // share its left edge.
    <div className="flex w-56 flex-col items-start gap-related text-left">
      <div className="flex flex-col gap-pair">
        <p className="type-heading text-foreground">{title}</p>
        {detail ? (
          <p className="type-body text-muted-foreground">{detail}</p>
        ) : null}
        {counts ? (
          <p className="font-mono type-meta tabular-nums text-muted-foreground">
            {counts}
          </p>
        ) : null}
      </div>
      <div
        aria-hidden
        className="relative h-1 w-full overflow-hidden rounded-md bg-zinc-800"
      >
        {isDeterminate ? (
          <div
            className="h-full w-full origin-left bg-teal-400 transition-[scale] duration-150 ease-linear"
            style={{ scale: `${clamped / 100} 1` }}
          />
        ) : (
          <span className="inline-loader-indeterminate absolute inset-y-0 w-1/3 bg-teal-400" />
        )}
      </div>
    </div>
  )
}
