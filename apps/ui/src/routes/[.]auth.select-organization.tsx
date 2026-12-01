import HyperDX from "@hyperdx/browser"
import { createFileRoute } from "@tanstack/react-router"
import { useState } from "react"

import { useSkeletonHold } from "@/components/ui/Skeleton"
import {
  OAuthOrganizationSelector,
  OAuthOrganizationSelectorSkeleton,
} from "@/features/auth/OAuthOrganizationSelector"
import { authClient, useListOrganizations } from "@/lib/auth-client"
import { getOAuthRedirectUri } from "@/lib/auth-continuation"

export const Route = createFileRoute("/.auth/select-organization")({
  component: OAuthOrganizationSelectionRoutePage,
})

/**
 * Shows the organization selection step of the OAuth flow: the person selects the organization for the app, and the flow continues to the app.
 * It is exported so that the stories can render it.
 */
export function OAuthOrganizationSelectionRoutePage() {
  const { data: organizations, isPending } = useListOrganizations()
  const showSkeleton = useSkeletonHold(isPending)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const continueAuthorization = async (organizationId: string) => {
    setError(null)
    setIsSubmitting(true)
    try {
      await authClient.organization.setActive({
        organizationId,
        fetchOptions: { throw: true },
      })
      HyperDX.addAction("org_switch")

      const { data, error: continueError } = await authClient.oauth2.continue({
        postLogin: true,
        fetchOptions: { throw: false },
      })
      if (continueError) {
        throw new Error(continueError.message ?? "Authorization failed")
      }

      const redirectUri = getOAuthRedirectUri(data)
      if (!redirectUri) {
        throw new Error("Authorization did not return a redirect URI")
      }
      window.location.href = redirectUri
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Could not select this organization",
      )
      setIsSubmitting(false)
    }
  }

  if (showSkeleton) {
    return <OAuthOrganizationSelectorSkeleton />
  }

  return (
    <OAuthOrganizationSelector
      organizations={(organizations ?? []).map(({ id, name, slug }) => ({
        id,
        name,
        slug,
      }))}
      error={error}
      isSubmitting={isSubmitting}
      onContinue={(organizationId) => {
        void continueAuthorization(organizationId)
      }}
    />
  )
}
