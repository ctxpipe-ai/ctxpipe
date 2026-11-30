import { IconExternalLink, IconX } from "@tabler/icons-react"

import { Button } from "@/components/ui/Button"
import { DOCS_URL } from "@/lib/docs-url"

import { FloatingPanel } from "./FloatingPanel"

/** Product guide: Workspaces → Graph */
const KNOWLEDGE_GRAPH_DOCS_URL = `${DOCS_URL}/docs/workspaces/graph`

type KnowledgeGraphIntroCalloutProps = {
  open: boolean
  onDismiss: () => void
}

/**
 * A dismissible tips panel that tells a new person how to use the knowledge
 * graph view. The explorer shows it until the person closes it.
 */
export function KnowledgeGraphIntroCallout({
  open,
  onDismiss,
}: KnowledgeGraphIntroCalloutProps) {
  if (!open) return null

  return (
    <FloatingPanel
      role="dialog"
      ariaLabel="Knowledge graph tips"
      className="pointer-events-auto w-full max-w-sm px-3 py-3"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="pr-1 text-sm font-medium text-foreground">
          Using this view
        </p>
        {/* flush-e and flush-y put the glyph on the content edge of the panel
            and on the center line of the title. */}
        <Button
          variant="quiet"
          size="sm"
          onPress={onDismiss}
          aria-label="Close tips"
          className="flush-e flush-y"
        >
          <IconX className="text-muted-foreground" aria-hidden />
        </Button>
      </div>
      <ul className="mt-2 list-outside list-disc space-y-1.5 pl-3.5 text-sm leading-snug text-muted-foreground marker:text-muted-foreground">
        <li>
          <span className="font-medium text-foreground">Explore</span> by
          click-dragging the background to pan and using the mouse wheel or
          trackpad to zoom.
        </li>
        <li>
          <span className="font-medium text-foreground">Inspect</span> a node to
          see its claims and neighbors in this Workspace’s projection.
        </li>
        <li>
          <span className="font-medium text-foreground">Monitor</span> activity
          to see when relationship evidence has changed recently.
        </li>
      </ul>
      <div className="mt-3 border-t border-border pt-3">
        <a
          href={KNOWLEDGE_GRAPH_DOCS_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-teal-400 hover:text-teal-300"
        >
          Docs
          <IconExternalLink className="size-4" aria-hidden />
        </a>
      </div>
    </FloatingPanel>
  )
}
