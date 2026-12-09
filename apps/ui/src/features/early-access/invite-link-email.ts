import { useEffect, useState } from "react"
import { z } from "zod"

/**
 * The invite email of the CRM links to `/invite/<token>#email=<address>`
 * (CTX-2014). A browser never sends a fragment to a server. This returns the
 * address of the fragment, or null when the fragment has no valid address.
 */
export function emailFromInviteLinkHash(hash: string): string | null {
  const raw = hash
    .replace(/^#/, "")
    .split("&")
    .find((part) => part.startsWith("email="))
    ?.slice("email=".length)
  if (!raw) return null
  let email: string
  try {
    // Strict: a malformed percent escape throws, and the value is ignored.
    email = decodeURIComponent(raw).trim()
  } catch {
    return null
  }
  return z.email().safeParse(email).success ? email : null
}

/**
 * Reads the invited address from the fragment of the page URL once, and then
 * removes the fragment from the address bar. The token path and the query
 * stay. The address stays only in this state: no storage, no telemetry.
 */
export function useInviteLinkEmail(): string | undefined {
  const [email] = useState(
    () => emailFromInviteLinkHash(window.location.hash) ?? undefined,
  )
  useEffect(() => {
    if (!window.location.hash) return
    const { pathname, search } = window.location
    // Keep the state of the router's history entry (its key and index).
    window.history.replaceState(window.history.state, "", pathname + search)
  }, [])
  return email
}
