import type { ReactNode } from "react"
import { Heading } from "react-aria-components"

import { cn } from "@/lib/utils"

/**
 * The title of a page, a section (a card) or a dialog, with an optional
 * description below it and optional actions on its right. Use it for each
 * title with a description: it gives the text roles and the `pair` space. A
 * `dialog` title names its React Aria `Dialog`. A `Card` gets it from
 * `CardHeader`.
 */
export function TitleBlock(props: {
  size: "page" | "section" | "dialog"
  title: ReactNode
  description?: ReactNode
  /** A button or a short status on the right of the title. */
  actions?: ReactNode
  /**
   * The heading level of a `section` title: 3 or 4 when the section is inside
   * a card or a section that has its own title.
   * @default 2
   */
  level?: 2 | 3 | 4
  /** The id of the title, for an `aria-labelledby` of a region. */
  titleId?: string
  className?: string
}) {
  const SectionHeading = `h${props.level ?? 2}` as const
  const titleClassName = cn(
    "text-balance text-foreground",
    props.size === "page" ? "type-title" : "type-heading",
  )
  return (
    <div
      className={cn(
        "flex items-start justify-between gap-related",
        props.className,
      )}
    >
      <div className="flex min-w-0 flex-col gap-pair">
        {props.size === "page" ? (
          <h1 id={props.titleId} className={titleClassName}>
            {props.title}
          </h1>
        ) : props.size === "dialog" ? (
          <Heading
            slot="title"
            level={2}
            id={props.titleId}
            className={titleClassName}
          >
            {props.title}
          </Heading>
        ) : (
          <SectionHeading id={props.titleId} className={titleClassName}>
            {props.title}
          </SectionHeading>
        )}
        {props.description ? (
          <div className="max-w-prose type-body text-muted-foreground">
            {props.description}
          </div>
        ) : null}
      </div>
      {props.actions ? (
        <div className="flex shrink-0 items-center gap-2">{props.actions}</div>
      ) : null}
    </div>
  )
}
