import type { ComponentProps, ReactNode } from "react"

import { TitleBlock } from "@/components/ui/TitleBlock"
import { twMerge } from "@/lib/utils"

/**
 * A tile on a page that holds one subject, such as the API keys of an
 * organization: a lighter surface with a hairline edge. Compose it from
 * `CardHeader`, `CardContent` and `CardFooter`. In the Workspace settings, use
 * `SettingsCard`, which adds the state edge and the status word.
 */
function Card({ className, children, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="card"
      className={twMerge(
        // In the dark theme `--card` is the page color, so the card has its own
        // lighter surface and a clear edge: a tile is a visible area, not a
        // wireframe. The header introduces the parts below it (`gap-related`).
        "relative wrap-anywhere ring-zinc-700/70 ring-1 bg-zinc-900/60 text-card-foreground gap-related text-sm has-[>img:first-child]:pt-0 *:[img:first-child]:rounded-t-md *:[img:last-child]:rounded-b-md flex flex-col rounded-md",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  )
}

/**
 * The top part of a `Card`: its title, an optional description and optional
 * actions, with the padding of the card.
 */
function CardHeader(props: {
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
  className?: string
}) {
  return (
    <TitleBlock
      size="section"
      title={props.title}
      description={props.description}
      actions={props.actions}
      className={twMerge("px-5 pt-5 [.border-b]:pb-5", props.className)}
    />
  )
}

/**
 * The body of a `Card`, with the side padding of the card. Put the main content
 * of the card in it.
 */
function CardContent({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="card-content"
      className={twMerge("px-5 last:pb-5", className)}
      {...props}
    />
  )
}

/**
 * The bottom row of a `Card` for its actions, such as a create button. Add
 * `border-t` to separate it from the content.
 */
function CardFooter({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="card-footer"
      className={twMerge(
        "rounded-b-md px-5 pb-5 [.border-t]:pt-5 flex items-center",
        className,
      )}
      {...props}
    />
  )
}

export { Card, CardHeader, CardFooter, CardContent }
