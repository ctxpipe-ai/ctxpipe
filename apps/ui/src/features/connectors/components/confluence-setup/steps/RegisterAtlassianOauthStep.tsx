"use client"

import { TitleBlock } from "@/components/ui/TitleBlock"

import { OrgAtlassianOauthPanel } from "../../OrgAtlassianOauthPanel"

type RegisterAtlassianOauthStepProps = {
  orgSlug: string
  atlassianConnectionId: string
  product?: "Confluence" | "Jira"
}

/**
 * The Confluence or Jira setup step of a self-hosted deployment where the admin
 * registers the Atlassian OAuth app before an account link.
 */
export function RegisterAtlassianOauthStep({
  orgSlug,
  atlassianConnectionId,
  product,
}: RegisterAtlassianOauthStepProps) {
  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Register Atlassian OAuth app"
        description="Self-hosted deployments use their own OAuth 2.0 (3LO) client in the Atlassian developer console. Follow the steps below and save your Client ID and secret before linking an account."
      />
      <OrgAtlassianOauthPanel
        embedded
        orgSlug={orgSlug}
        connectionId={atlassianConnectionId}
        product={product}
      />
    </div>
  )
}
