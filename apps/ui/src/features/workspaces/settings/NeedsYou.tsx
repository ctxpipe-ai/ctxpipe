import { IconAlertTriangle } from "@tabler/icons-react"

import { warningSurface } from "@/components/ui/InlineAlert"

import { Need, type NeedsYouProps } from "./Need"
import type { WorkspaceNeed } from "./workspace-needs"

/**
 * The list at the top of Workspace settings: what the user must do now. Each
 * item is one cause. It says what is wrong, what waits for the fix, and it
 * has one button. The first item unblocks the most, so its button is the
 * primary action of the page. An item goes away when its cause is gone.
 */
export function NeedsYou(props: NeedsYouProps) {
  const { needs } = props.state
  return (
    // The one warning signal of the page. It has the surface of an
    // `InlineAlert`, but it is a section: it holds a list with headings, and a
    // `role="alert"` would read all of it aloud each time that it changes.
    <section
      aria-labelledby="workspace-needs-you"
      className={`rounded-md border px-5 pt-5 ${warningSurface}`}
    >
      <div className="flex items-start gap-3">
        {/* The box of the row chevron, so the titles share one text edge. */}
        <span className="flex w-4 shrink-0 justify-center">
          <IconAlertTriangle
            aria-hidden
            className="cap-icon type-heading text-amber-300"
          />
        </span>
        <h2 id="workspace-needs-you" className="type-heading text-foreground">
          {needs.length === 1
            ? "1 thing needs you"
            : `${needs.length} things need you`}
        </h2>
      </div>
      <ul className="mt-1 divide-y divide-white/[0.08]">
        {needs.map((need, index) => (
          <Need
            key={needKey(need)}
            {...props}
            need={need}
            variant={index === 0 ? "primary" : "secondary"}
          />
        ))}
      </ul>
    </section>
  )
}

function needKey(need: WorkspaceNeed): string {
  switch (need.kind) {
    case "upgrade":
      return need.item.key
    case "source_access":
      return `${need.kind}:${need.connectionId}`
    case "source_connection":
      return `${need.kind}:${need.sources[0].path}`
    case "read_failed":
      return `${need.kind}:${need.part}`
    default:
      return need.kind
  }
}
