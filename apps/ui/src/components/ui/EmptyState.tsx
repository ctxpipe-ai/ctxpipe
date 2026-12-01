import type { ReactNode } from "react"

import { TitleBlock } from "@/components/ui/TitleBlock"
import { cn } from "@/lib/utils"

/**
 * The state of a page, a pane or a section that has nothing to show yet: a
 * title that names the state, one sentence that tells why or what comes
 * next, and the actions that fill it. The title and the sentence have the
 * `pair` space, and the actions have the `related` space below them. Use
 * `align="start"` in a list or a section, where the text edge is on the left;
 * the default centers the state in its region. In a section that has its own
 * title, give `size="step"`, so that the title of the section leads. Give at
 * most one primary action. The empty body of a `Card` uses `CardEmpty`.
 */
export function EmptyState(props: {
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
  /** @default "center" */
  align?: "center" | "start"
  /** The size of the title (see `TitleBlock`). @default "section" */
  size?: "section" | "step"
  /** The heading level of the title (see `TitleBlock`). */
  level?: 2 | 3 | 4
  className?: string
}) {
  const center = (props.align ?? "center") === "center"
  return (
    <div
      className={cn(
        "flex flex-col gap-related",
        center && "items-center text-center",
        props.className,
      )}
    >
      <TitleBlock
        size={props.size ?? "section"}
        level={props.level}
        title={props.title}
        description={props.description}
        className={cn(center && "justify-center")}
      />
      {props.actions ? (
        <div className="flex flex-wrap gap-2">{props.actions}</div>
      ) : null}
    </div>
  )
}
