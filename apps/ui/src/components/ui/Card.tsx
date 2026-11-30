import type { ComponentProps } from "react"
import { twMerge } from "tailwind-merge"

/**
 * A tile on a page that holds one subject, such as the API keys of an
 * organization: a lighter surface with a hairline edge. Compose it from
 * `CardHeader`, `CardContent` and `CardFooter`; `size="sm"` gives less space.
 * In the Workspace settings, use `SettingsCard`, which adds the state edge and
 * the status word.
 */
function Card({
  className,
  size = "default",
  children,
  ...props
}: ComponentProps<"div"> & { size?: "default" | "sm" }) {
  return (
    <div
      data-slot="card"
      data-size={size}
      className={twMerge(
        // In the dark theme `--card` is the page color, so the card has its own
        // lighter surface and a clear edge: a tile is a visible area, not a
        // wireframe.
        "relative wrap-anywhere ring-zinc-700/70 ring-1 bg-zinc-900/60 text-card-foreground gap-7 text-sm has-[>img:first-child]:pt-0 data-[size=sm]:gap-5 data-[size=sm]:py-4 *:[img:first-child]:rounded-t-md *:[img:last-child]:rounded-b-md group/card flex flex-col rounded-md",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  )
}

/**
 * The top part of a `Card`: a `CardTitle` and an optional `CardDescription`,
 * with the padding of the card.
 */
function CardHeader({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="card-header"
      className={twMerge(
        "gap-1 rounded-t-md px-6 pt-6 group-data-[size=sm]/card:px-5 [.border-b]:pb-6 group-data-[size=sm]/card:[.border-b]:pb-4 group/card-header @container/card-header grid auto-rows-min items-start has-data-[slot=card-action]:grid-cols-[1fr_auto] has-data-[slot=card-description]:grid-rows-[auto_auto]",
        className,
      )}
      {...props}
    />
  )
}

/** The title of a `Card`, in medium text. Put it in a `CardHeader`. */
function CardTitle({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="card-title"
      className={twMerge(
        "trim-cap-start text-base leading-normal font-medium group-data-[size=sm]/card:text-sm",
        className,
      )}
      {...props}
    />
  )
}

/**
 * One muted sentence below the `CardTitle` that says what the card is for. Put
 * it in a `CardHeader`.
 */
function CardDescription({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="card-description"
      className={twMerge("text-muted-foreground text-sm", className)}
      {...props}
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
      className={twMerge("px-6 py-5 group-data-[size=sm]/card:px-5", className)}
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
        "rounded-b-md px-6 pb-6 pt-0 group-data-[size=sm]/card:px-5 [.border-t]:pt-6 group-data-[size=sm]/card:[.border-t]:pt-4 flex items-center",
        className,
      )}
      {...props}
    />
  )
}

export { Card, CardHeader, CardFooter, CardTitle, CardDescription, CardContent }
