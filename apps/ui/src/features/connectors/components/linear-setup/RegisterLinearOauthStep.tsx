"use client"

import { TitleBlock } from "@/components/ui/TitleBlock"

import { LinearOauthAppPanel } from "./LinearOauthAppPanel"

type RegisterLinearOauthStepProps = {
  orgSlug: string
  connectionId: string
}

/**
 * The Linear setup step of a self-hosted deployment where the admin creates a
 * Linear application and saves its credentials before connecting a workspace.
 */
export function RegisterLinearOauthStep({
  orgSlug,
  connectionId,
}: RegisterLinearOauthStepProps) {
  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Register Linear OAuth app"
        description="Create a Linear application for this deployment. Linear shows the client ID and client secret only after you click Create. Save those here with the webhook signing secret from the create form, then connect a workspace."
      />
      <LinearOauthAppPanel orgSlug={orgSlug} connectionId={connectionId} />
    </div>
  )
}
