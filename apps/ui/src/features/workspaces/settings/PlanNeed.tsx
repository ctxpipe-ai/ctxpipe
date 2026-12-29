import {
  BillingLink,
  ingestionPausedCopy,
  sourceLimitCopy,
} from "@/features/workspace-sources/SourcePlanNotice"
import { MEMBER_ASK_ADMIN } from "@/features/workspace-upgrades/upgrade-copy"
import { useIsOrgAdmin } from "@/lib/org-member-role"

import { NeedItem } from "./NeedItem"
import type { WorkspaceNeed } from "./workspace-needs"

/** What the plan of the organization stops: an owner or admin opens Billing. */
export function PlanNeed(props: {
  orgSlug: string
  need: Extract<WorkspaceNeed, { kind: "ingestion_paused" | "source_limit" }>
  variant: "primary" | "secondary"
  onShowDetails: () => void
}) {
  const { orgSlug, need, variant } = props
  // Null while the role loads: then no action shows.
  const isAdmin = useIsOrgAdmin(orgSlug)
  const paused = need.kind === "ingestion_paused"
  const copy = paused
    ? ingestionPausedCopy
    : sourceLimitCopy(need.plan, need.sources)
  return (
    <NeedItem
      title={copy.title}
      stops={paused ? need.stops : undefined}
      action={
        isAdmin ? (
          <BillingLink orgSlug={orgSlug} variant={variant} />
        ) : isAdmin === false ? (
          <p className="type-meta text-muted-foreground">{MEMBER_ASK_ADMIN}</p>
        ) : null
      }
      onShowDetails={paused ? undefined : props.onShowDetails}
    >
      <p>{copy.body}</p>
    </NeedItem>
  )
}
