import { createFileRoute } from "@tanstack/react-router"
import { useState } from "react"

import { useSkeletonHold } from "@/components/ui/Skeleton"
import {
  redirectTarget,
  useOAuthClientName,
  useOAuthRequestParams,
} from "@/features/auth/oauth-request"
import {
  OAuthConsent,
  OAuthConsentSkeleton,
} from "@/features/auth/OAuthConsent"
import { authClient, useListOrganizations, useSession } from "@/lib/auth-client"
import { getOAuthRedirectUri } from "@/lib/auth-continuation"

function readActiveOrganizationId(session: unknown): string | null {
  if (!session || typeof session !== "object") return null
  const value = Reflect.get(session, "activeOrganizationId")
  return typeof value === "string" ? value : null
}

export const Route = createFileRoute("/.auth/consent")({
  component: ConsentPage,
})

/**
 * Shows the OAuth consent page, where a signed-in person allows or denies an app (for example an MCP client) access to ctxpipe.
 * It is exported so that the stories can render it.
 */
export function ConsentPage() {
  const [isSubmitting, setIsSubmitting] = useState<"allow" | "deny" | null>(
    null,
  )
  const [error, setError] = useState<string | null>(null)
  const { data: sessionData, isPending: sessionPending } = useSession()
  const { data: organizations, isPending: organizationsPending } =
    useListOrganizations()
  const searchParams = useOAuthRequestParams("/.auth/consent")
  const clientId = searchParams.get("client_id")
  const { data: clientName = null, isLoading: clientNameLoading } =
    useOAuthClientName(clientId)
  const showSkeleton = useSkeletonHold(
    sessionPending || organizationsPending || clientNameLoading,
  )

  const returnTarget = redirectTarget(searchParams.get("redirect_uri"))
  const requestedScope = searchParams.get("scope") ?? undefined
  const scopes = requestedScope?.split(" ").filter(Boolean) ?? []
  const activeOrganizationId = readActiveOrganizationId(sessionData?.session)
  const currentOrganization =
    organizations?.find(({ id }) => id === activeOrganizationId) ??
    (organizations?.length === 1 ? organizations[0] : null)

  const handleConsent = async (
    accept: boolean,
    allowedScopes: string[] = [],
    organizationIds: string[] = [],
  ) => {
    setError(null)
    setIsSubmitting(accept ? "allow" : "deny")

    const { data, error: requestError } = await authClient.oauth2.consent({
      accept,
      // Send exactly what the user allowed. Never fall back to the request:
      // it can hold ctxpipe:write that the user did not tick.
      scope: accept ? allowedScopes.join(" ") : undefined,
      fetchOptions: {
        throw: false,
        // The grant reaches exactly these orgs; the backend checks each one.
        headers:
          accept && organizationIds.length > 0
            ? { "x-ctxpipe-oauth-organization": organizationIds.join(",") }
            : undefined,
      },
    })

    if (requestError) {
      setError(requestError.message ?? "Authorization failed")
      setIsSubmitting(null)
      return
    }

    const redirectUri = getOAuthRedirectUri(data)

    if (redirectUri) {
      window.location.href = redirectUri
      return
    }

    setError("Authorization did not return to the requesting client")
    setIsSubmitting(null)
  }

  if (showSkeleton) {
    return (
      <OAuthConsentSkeleton scopes={scopes} redirectTarget={returnTarget} />
    )
  }

  return (
    <OAuthConsent
      clientId={clientId}
      clientName={clientName}
      redirectTarget={returnTarget}
      email={
        typeof sessionData?.user.email === "string"
          ? sessionData.user.email
          : null
      }
      scopes={scopes}
      organizations={(organizations ?? []).map(({ id, name, slug }) => ({
        id,
        name,
        slug,
      }))}
      defaultOrganizationIds={
        currentOrganization ? [currentOrganization.id] : []
      }
      error={error}
      isSubmitting={isSubmitting}
      onAllow={(allowedScopes, organizationIds) => {
        void handleConsent(true, allowedScopes, organizationIds)
      }}
      onDeny={() => {
        void handleConsent(false)
      }}
    />
  )
}
