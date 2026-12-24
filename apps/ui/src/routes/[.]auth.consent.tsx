import { useQuery } from "@tanstack/react-query"
import { createFileRoute, useLocation } from "@tanstack/react-router"
import { useState } from "react"

import { AuthFrame } from "@/components/Logo/Logo"
import { useSkeletonHold } from "@/components/ui/Skeleton"
import { redirectTarget } from "@/features/auth/oauth-request"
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

  // Better Auth signs the browser query string. Storybook uses a memory router.
  const routerSearch = useLocation({ select: (location) => location.searchStr })
  const searchStr =
    typeof window !== "undefined" &&
    window.location.pathname === "/.auth/consent"
      ? window.location.search
      : routerSearch
  const searchParams = new URLSearchParams(searchStr)

  const clientId = searchParams.get("client_id")
  // The name that the client gave when it registered, or null. Any client can
  // give any name, so the page also shows where the browser goes back to.
  const { data: clientName = null, isLoading: clientNameLoading } = useQuery({
    queryKey: ["oauth-public-client", clientId],
    queryFn: async () => {
      const { data } = await authClient.oauth2.publicClient({
        query: { client_id: clientId ?? "" },
        fetchOptions: { throw: false },
      })
      return data?.client_name?.trim() || null
    },
    enabled: clientId !== null,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  })
  const showSkeleton = useSkeletonHold(
    sessionPending || organizationsPending || clientNameLoading,
  )

  const returnTarget = redirectTarget(searchParams.get("redirect_uri"))
  const requestedScope = searchParams.get("scope") ?? undefined
  const scopes = requestedScope?.split(" ").filter(Boolean) ?? []
  const activeOrganizationId = readActiveOrganizationId(sessionData?.session)
  const currentOrganization = organizations?.find(
    ({ id }) => id === activeOrganizationId,
  )

  const handleConsent = async (
    accept: boolean,
    allowedScopes: string[] = [],
    organizationIds: string[] = [],
  ) => {
    setError(null)
    setIsSubmitting(accept ? "allow" : "deny")

    let reply
    try {
      reply = await authClient.oauth2.consent({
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
    } catch {
      // A network failure rejects; the person can try again.
      setError("Could not reach ctxpipe. Try again.")
      setIsSubmitting(null)
      return
    }
    const { data, error: requestError } = reply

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

  return (
    <AuthFrame>
      {showSkeleton ? (
        <OAuthConsentSkeleton scopes={scopes} redirectTarget={returnTarget} />
      ) : (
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
      )}
    </AuthFrame>
  )
}
