import { EmptyState } from "@/components/ui/EmptyState"

export type EmptyReason = "no-projection"

const COPY: Record<EmptyReason, { title: string; body: string }> = {
  "no-projection": {
    title: "No projection yet",
    body: "Graph shows this Workspace’s hydrate units and claims. It appears after the first successful hydrate.",
  },
}

/**
 * The empty state of the knowledge graph view. It tells the person why there is
 * no graph yet (for example, no successful hydrate) and what makes it appear.
 */
export function KnowledgeGraphEmpty({ reason }: { reason: EmptyReason }) {
  const copy = COPY[reason]
  return (
    <div className="absolute inset-0 z-20 flex items-center justify-center px-6">
      <EmptyState
        className="w-full max-w-sm"
        title={copy.title}
        description={copy.body}
      />
    </div>
  )
}
