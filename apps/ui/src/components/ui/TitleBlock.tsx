import type { ReactNode } from "react"
import { Heading } from "react-aria-components"

import { cn } from "@/lib/utils"

/**
 * The title of a page, a section (a card), a dialog or a step, with an
 * optional description below it and optional actions on its right. Use it for
 * each title with a description: it gives the text roles and the `pair` space.
 * A `dialog` title names its React Aria `Dialog`. A `step` title (a step of a
 * setup dialog, a group in a card body) has the label role, so that the title
 * of its dialog or card leads. An `onboarding` title is the large title of
 * an onboarding slide, with the `related` space to its subtitle; it follows
 * the text alignment of its parent. A `Card` gets it from `CardHeader`.
 */
export function TitleBlock(props: {
  size: "page" | "section" | "dialog" | "step" | "onboarding"
  title: ReactNode
  description?: ReactNode
  /** A button or a short status on the right of the title. */
  actions?: ReactNode
  /**
   * The heading level of a `section`, `step` or `onboarding` title: 3 or 4
   * when it is inside a card or a section that has its own title.
   * @default 2 for a section, 3 for a step, 1 for onboarding
   */
  level?: 2 | 3 | 4
  /** The id of the title, for an `aria-labelledby` of a region. */
  titleId?: string
  className?: string
}) {
  const onboarding = props.size === "onboarding"
  const SectionHeading =
    `h${props.level ?? (onboarding ? 1 : props.size === "step" ? 3 : 2)}` as const
  const titleClassName = cn(
    "text-balance",
    onboarding
      ? "trim-cap text-3xl font-semibold text-zinc-100 sm:text-4xl"
      : props.size === "page"
        ? "type-title text-foreground"
        : props.size === "step"
          ? "type-label text-foreground"
          : "type-heading text-foreground",
  )
  return (
    <div
      className={cn(
        "flex items-start justify-between gap-related",
        props.className,
      )}
    >
      <div
        className={cn(
          "flex min-w-0 flex-col",
          onboarding ? "flex-1 gap-related" : "gap-pair",
        )}
      >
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
          <div
            className={
              onboarding
                ? "trim-cap text-lg text-zinc-400"
                : "max-w-prose type-body text-pretty text-muted-foreground"
            }
          >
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
