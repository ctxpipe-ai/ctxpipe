import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

/**
 * The heading of one step in the body of a connector setup dialog, with an
 * optional description. The heading is a label, smaller than the dialog
 * title, so that the dialog title leads. The heading and its description
 * have the `pair` space. Put the step in a `space-y-related` block, so that
 * the blocks of the step have the `related` space.
 */
export function SetupStepHeading(props: {
  title: ReactNode
  description?: ReactNode
}) {
  return (
    <div className="flex flex-col gap-pair">
      <h3 className="type-label text-foreground">{props.title}</h3>
      {props.description ? (
        <div className="max-w-prose type-body text-muted-foreground">
          {props.description}
        </div>
      ) : null}
    </div>
  )
}

/**
 * The numbered instructions of a setup step. Each item is a paragraph with
 * the body role, and the items have the `related` space. An item that holds
 * a block after its text (a `CopyableUrl`) puts its text in a `type-body`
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
