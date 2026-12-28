import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"

import { organizationBillingOptions } from "@/features/organization/organizationBilling"
import { organizationViewClassNames } from "@/features/organization/organizationViewTheme"
import { useOrgMemberRole } from "@/lib/org-member-role"
import { isAdminRole } from "@/lib/session-user"
import { useGetAuthConfig } from "@/lib/useGetAuthConfig"
import { cn } from "@/lib/utils"

const NAV_ITEMS = [
  { view: "settings", label: "Settings" },
  { view: "members", label: "Members" },
  { view: "api-keys", label: "API Keys" },
] as const

const itemClassName = cn(
  "flex w-full justify-start px-3 py-2 text-sm font-normal tracking-normal transition-colors hover:bg-white/[0.05]",
  organizationViewClassNames.sidebar?.button,
)

/**
 * The side navigation of the settings pages of one organization. It marks the
 * `current` view. An owner or an admin also gets the Billing link, when
 * billing applies to the organization. For the settings of the account, use `AccountSettingsNav`.
 */
export function OrganizationSettingsNav(props: {
  orgSlug: string
  current: string
}) {
  const { orgSlug, current } = props
  const hasBillingService = useGetAuthConfig().data?.billing === true
  const role = useOrgMemberRole(orgSlug, { enabled: hasBillingService })
  const canOpenBilling = hasBillingService && isAdminRole(role.data?.role)
  const billing = useQuery({
    ...organizationBillingOptions(orgSlug),
    enabled: canOpenBilling,
  })

  return (
    <nav
      aria-label="Organization settings"
      className={cn(
        "flex w-full flex-col gap-1 md:w-48 lg:w-60",
        organizationViewClassNames.sidebar?.base,
      )}
    >
      {NAV_ITEMS.map((item) => {
        const isActive = current === item.view
        return (
          <Link
            key={item.view}
            to="/$orgSlug/organization/$organizationView"
            params={{ orgSlug, organizationView: item.view }}
          >
            <span
              className={cn(
                itemClassName,
                isActive ? "font-medium text-teal-400" : "text-foreground/70",
                isActive && organizationViewClassNames.sidebar?.buttonActive,
              )}
            >
              {item.label}
            </span>
          </Link>
        )
      })}
      {canOpenBilling && billing.data?.enabled ? (
        // A plain anchor: `Link` navigates in the client router, and this
        // path is a backend route that redirects to the billing service. That
        // service checks the Referer, so keep `noreferrer` off this link.
        <a href={`/${orgSlug}/api/v1/billing`}>
          <span className={cn(itemClassName, "text-foreground/70")}>
            Billing
          </span>
        </a>
      ) : null}
    </nav>
  )
}
