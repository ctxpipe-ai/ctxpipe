import type { TablerIcon } from "@tabler/icons-react"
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
        "relative wrap-anywhere ring-zinc-700/70 ring-1 bg-zinc-900/60 text-card-foreground gap-related text-sm flex flex-col rounded-md",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  )
}

/**
 * The top part of a `Card`: its title and an optional description, with the
 * padding of the card.
 */
function CardHeader(props: { title: ReactNode; description?: ReactNode }) {
  return (
    <TitleBlock
      size="section"
      title={props.title}
      description={props.description}
      className="px-5 pt-5"
    />
  )
}

/**
 * The body of a `Card`, with the side padding of the card. Put the main content
 * of the card in it. The body has the cap trim at its top: when it starts with
 * a text block, that text starts at the `related` gap below the header. A
 * flex or a grid child stops the trim, so give the text in it a `type-*` role
 * (as `CardEmpty` does).
 */
function CardContent({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="card-content"
      className={twMerge("px-5 last:pb-5 trim-cap-start", className)}
      {...props}
    />
  )
}

/**
 * The empty state of a `Card` body: an icon, a title and one line that tells
 * how the first item comes. Put it in `CardContent`. The texts have their roles
 * with the cap trim, so the space above the title is the gap of the card.
 */
function CardEmpty(props: {
  icon: TablerIcon
  title: ReactNode
  description: ReactNode
}) {
  const Icon = props.icon
  return (
    <div className="flex max-w-prose items-start gap-3">
      <span className="ctx-node h-9 w-9 shrink-0">
        <Icon className="size-4 text-muted-foreground" aria-hidden />
      </span>
      <div className="flex min-w-0 flex-col gap-pair">
        <p className="type-label text-foreground">{props.title}</p>
        <p className="type-body text-muted-foreground">{props.description}</p>
      </div>
    </div>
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

export { Card, CardHeader, CardFooter, CardContent, CardEmpty }
