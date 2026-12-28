import { queryOptions } from "@tanstack/react-query"

import { client } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"

/**
 * Whether billing applies to the organization. The backend answers only an
 * owner or an admin.
 */
export function organizationBillingOptions(orgSlug: string) {
  return queryOptions({
    queryKey: ["organization-billing", orgSlug] as const,
    queryFn: async () =>
      readApiJson(
        await client[":orgSlug"].api.v1.billing.status.$get({
          param: { orgSlug },
        }),
        { message: "Failed to load the billing status" },
      ),
  })
}
