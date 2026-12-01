import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

/**
 * Label and value pairs that describe one thing, such as the account and the
 * Workspace of a connection: each label sits above its value. Use it to show
 * values that the user reads; use form fields for values that the user edits.
 * Give `className="grid sm:grid-cols-2"` for two columns.
 */
export function DescriptionList(props: {
  items: ReadonlyArray<{ label: string; value: ReactNode }>
  className?: string
}) {
  return (
    <dl className={cn("flex flex-col gap-related", props.className)}>
      {props.items.map((item) => (
        <div key={item.label} className="flex min-w-0 flex-col gap-pair">
          <dt className="type-label text-muted-foreground">{item.label}</dt>
          <dd className="type-body text-foreground">{item.value}</dd>
        </div>
      ))}
    </dl>
  )
}
