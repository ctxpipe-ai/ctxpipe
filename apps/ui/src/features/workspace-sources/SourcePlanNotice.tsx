import { buttonStyles } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { useIsOrgAdmin } from "@/lib/org-member-role"

import type { WorkspaceSourceListResponse } from "./queries"

/**
 * What the plan of the organization stops in this list: a pause of ingestion,
 * and the sources that are over the source limit. Each notice says what goes
 * on and who can change it.
 */
export function SourcePlanNotice(props: {
  orgSlug: string
  plan: NonNullable<WorkspaceSourceListResponse["plan"]>
  overLimitCount: number
}) {
  const { orgSlug, plan, overLimitCount } = props
  const isAdmin = useIsOrgAdmin(orgSlug)
  const overLimit = plan.sourceLimit !== null && overLimitCount > 0
  if (!plan.ingestionPaused && !overLimit) return null
  // The role is null while it loads: then neither the link nor the note shows.
  const memberNote =
    isAdmin === false ? " Ask an owner or admin to open Billing." : ""
  const billingLink = isAdmin ? (
    // A plain anchor, as in `OrganizationSettingsNav`: the path is a backend
    // route, and the billing service checks the Referer.
    <a
      href={`/${orgSlug}/api/v1/billing`}
      className={buttonStyles({ variant: "secondary", size: "sm" })}
    >
      Open Billing
    </a>
  ) : null
  return (
    <div className="mt-related flex flex-col gap-related">
      {plan.ingestionPaused ? (
        <InlineAlert
          variant="warning"
          title="Ingestion is paused"
          actions={billingLink}
        >
          <p className="max-w-prose">
            ctxpipe reads no new changes for this organization now. Search, MCP
            and chat still use what it read before. When ingestion is active
            again, ctxpipe reads the changes that it missed.{memberNote}
          </p>
        </InlineAlert>
      ) : null}
      {overLimit ? (
        <InlineAlert
          variant="warning"
          title={
            overLimitCount === 1
              ? "1 source is over the limit of your plan"
              : `${overLimitCount} sources are over the limit of your plan`
          }
          actions={billingLink}
        >
          <p className="max-w-prose">
            The plan {plan.name} includes {plan.sourceLimit}{" "}
            {plan.sourceLimit === 1 ? "source" : "sources"}. The limit counts
            the sources of all Workspaces together, so a repository in two
            Workspaces counts twice. The oldest sources keep working. Remove a
            source to make room, or change the plan.{memberNote}
          </p>
        </InlineAlert>
      ) : null}
    </div>
  )
}
