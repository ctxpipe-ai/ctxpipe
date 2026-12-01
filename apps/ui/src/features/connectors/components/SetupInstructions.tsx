import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

/**
 * The numbered instructions of a setup step. Each item is a paragraph with
 * the body role, and the items have the `related` space. An item that holds
 * a block after its text (a `CopyableBlock`) puts its text in a `type-body`
 * paragraph and the block `pair` below it.
 */
export function SetupInstructions(props: {
  children: ReactNode
  /** `space-y-group` for items that hold groups of their own. */
  className?: string
}) {
  return (
    <ol
      className={cn(
        "list-decimal space-y-related pl-5 text-muted-foreground *:type-body",
        props.className,
      )}
    >
      {props.children}
    </ol>
  )
}
