import HyperDX from "@hyperdx/browser"
import { createFileRoute } from "@tanstack/react-router"
import { useState } from "react"

import { AuthFrame } from "@/components/Logo/Logo"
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
 * The person can also deny the connection here; the app then gets `access_denied`.
 * It is exported so that the stories can render it.
 */
export function OAuthOrganizationSelectionRoutePage() {
  const { data: organizations, isPending } = useListOrganizations()
  const showSkeleton = useSkeletonHold(isPending)
  const [isSubmitting, setIsSubmitting] = useState<"continue" | "deny" | null>(
    null,
  )
  const [error, setError] = useState<string | null>(null)

  const continueAuthorization = async (organizationId: string) => {
    setError(null)
    setIsSubmitting("continue")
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
      setIsSubmitting(null)
    }
  }

  // A deny goes through the consent endpoint, as on the consent page: it
  // sends the app back to its redirect URI with `access_denied`.
  const denyAuthorization = async () => {
    setError(null)
    setIsSubmitting("deny")
    try {
      const { data, error: denyError } = await authClient.oauth2.consent({
        accept: false,
        fetchOptions: { throw: false },
      })
      const redirectUri = denyError ? null : getOAuthRedirectUri(data)
      if (redirectUri) {
        window.location.href = redirectUri
        return
      }
      setError(denyError?.message ?? "Could not deny the request")
    } catch {
      // A network failure rejects; the person can try again.
      setError("Could not deny the request")
    }
    setIsSubmitting(null)
  }

  return (
    <AuthFrame>
      {showSkeleton ? (
        <OAuthOrganizationSelectorSkeleton />
      ) : (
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
          onDeny={() => {
            void denyAuthorization()
          }}
        />
      )}
    </AuthFrame>
  )
}
