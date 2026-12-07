import { useQuery } from "@tanstack/react-query"
import { useLocation } from "@tanstack/react-router"

import { authClient } from "@/lib/auth-client"

/**
 * The query string of the OAuth request that an OAuth page continues. Better
 * Auth signs the query string of the browser, so the page reads it there. A
 * story has a memory router, so it reads the router.
 */
export function useOAuthRequestParams(pathname: string): URLSearchParams {
  const routerSearch = useLocation({ select: (location) => location.searchStr })
  return new URLSearchParams(
    typeof window !== "undefined" && window.location.pathname === pathname
      ? window.location.search
      : routerSearch,
  )
}

/**
 * The name that the OAuth client gave when it registered. The data is null
 * when the client gave no name or the lookup failed. Any client can give any
 * name, so show it with the place that the browser goes back to
 * (`redirectTarget`).
 */
export function useOAuthClientName(clientId: string | null) {
  return useQuery({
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
}

/**
 * The place that the browser goes back to after an allow or a deny: the host
 * of the redirect URI of the request. A URI with an app scheme (not http or
 * https) keeps its scheme, because the scheme names the app. Better Auth
 * checks the URI against the registered client before it signs the request.
 */
export function redirectTarget(redirectUri: string | null): string | null {
  if (!redirectUri) return null
  let url: URL
  try {
    url = new URL(redirectUri)
  } catch {
    return null
  }
  if (url.protocol === "http:" || url.protocol === "https:") {
    return url.hostname
  }
  return url.hostname
    ? `${url.protocol}//${url.hostname}`
    : url.protocol.slice(0, -1)
}
