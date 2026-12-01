import { IconLoader } from "@tabler/icons-react"
import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

/**
 * A small icon that turns, with the `status` role and the label "Loading". Use
 * it only for a short wait inside a control, such as the send button of the
 * chat prompt. Use `InlineLoader` for a process wait (an install, a sign-in or
 * another outside step), `Button` with `isPending` for a button, and
 * `Skeleton` for content that loads.
 */
function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    <IconLoader
      role="status"
      aria-label="Loading"
      className={cn("size-4 animate-spin", className)}
      {...props}
    />
  )
}

/**
 * A short status line with a spinner, such as "Loading install options…" in a
 * setup step. The spinner is a `cap-icon`, so it centers on the first line of
 * the text, and the text has the body role. Give the gap, the padding or a
 * frame in `className`.
 */
function SpinnerLine(props: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "flex items-start gap-2 text-sm text-muted-foreground",
        props.className,
      )}
    >
      <span className="cap-icon">
        <Spinner className="size-full" />
      </span>
      <p className="type-body">{props.children}</p>
    </div>
  )
}

export { Spinner, SpinnerLine }
