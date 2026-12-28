import { buttonStyles } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { useIsOrgAdmin } from "@/lib/org-member-role"

import type { WorkspaceSourceListResponse } from "./queries"

type SourcePlan = NonNullable<WorkspaceSourceListResponse["plan"]>

/** What a pause of ingestion means, for the notice and for the settings list. */
export const ingestionPausedCopy = {
  title: "Ingestion is paused",
  body: "The plan of your organization pauses ingestion, so ctxpipe reads no new changes now. Search, MCP and chat still use what it read before. When ingestion is active again, ctxpipe reads the changes that it missed.",
}

/** What the source limit means, for the notice and for the settings list. */
export function sourceLimitCopy(
  plan: Pick<SourcePlan, "name"> & { sourceLimit: number },
  overLimitCount: number,
) {
  return {
    title:
      overLimitCount === 1
        ? "1 source is over the limit of your plan"
        : `${overLimitCount} sources are over the limit of your plan`,
    body: `The plan ${plan.name} includes ${plan.sourceLimit} ${
      plan.sourceLimit === 1 ? "source" : "sources"
    }. The limit counts the sources of all Workspaces together, so a repository in two Workspaces counts twice. The oldest sources keep working. Remove a source to make room, or change the plan.`,
  }
}

/** The button that opens the billing service. Only for an owner or admin. */
export function BillingLink(props: {
  orgSlug: string
  variant: "primary" | "secondary"
}) {
  return (
    // A plain anchor, as in `OrganizationSettingsNav`: the path is a backend
    // route, and the billing service checks the Referer.
    <a
      href={`/${props.orgSlug}/api/v1/billing`}
      className={buttonStyles({ variant: props.variant, size: "sm" })}
    >
      Open Billing
    </a>
  )
}

/**
 * What the plan of the organization stops in this list: a pause of ingestion,
 * and the sources that are over the source limit. Each notice says what goes
 * on and who can change it. In Workspace settings, the list of what needs the
 * user has these two as items.
 */
export function SourcePlanNotice(props: {
  orgSlug: string
  plan: SourcePlan
  overLimitCount: number
}) {
  const { orgSlug, plan, overLimitCount } = props
  const isAdmin = useIsOrgAdmin(orgSlug)
  const { sourceLimit } = plan
  const notices = [
    ...(plan.ingestionPaused ? [ingestionPausedCopy] : []),
    ...(sourceLimit !== null && overLimitCount > 0
      ? [sourceLimitCopy({ name: plan.name, sourceLimit }, overLimitCount)]
      : []),
  ]
  if (!notices.length) return null
  return (
    <div className="mt-related flex flex-col gap-related">
      {notices.map((notice) => (
        <InlineAlert
          key={notice.title}
          variant="warning"
          title={notice.title}
          actions={
            isAdmin ? (
              <BillingLink orgSlug={orgSlug} variant="secondary" />
            ) : null
          }
        >
          <p className="max-w-prose">
            {notice.body}
            {/* The role is null while it loads: then neither the link nor the
                note shows. */}
            {isAdmin === false
              ? " Ask an owner or admin to open Billing."
              : null}
          </p>
        </InlineAlert>
      ))}
    </div>
  )
}
