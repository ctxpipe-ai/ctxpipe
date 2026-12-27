import { useEffect, useEffectEvent } from "react"
import { z } from "zod"

const resultSchema = z.object({
  type: z.string(),
  orgSlug: z.string(),
  connectionId: z.string().min(1).optional(),
  error: z.string().min(1).optional(),
})

const storageKey = (provider: string) => `${provider}-setup-result`

/** Remove a result that an earlier popup left, before a new one opens. */
export function clearOAuthPopupResult(provider: string) {
  window.localStorage.removeItem(storageKey(provider))
}

/** Opens the page of a provider that asks for the access. */
export function openOAuthPopup(provider: string, authorizationUrl: string) {
  if (
    !window.open(
      authorizationUrl,
      `ctxpipe-${provider}-oauth`,
      "popup,width=640,height=760",
    )
  )
    throw new Error("Allow pop-ups for this site, then try again.")
}

/**
 * Listens for the result of the OAuth popup of one connector, while
 * `isEnabled`. The relay page of the backend (`oauthRelayResponse`) sends the
 * result as a message and saves it in `localStorage`, because a provider page
 * can cut the link between the popup and this page. A result of another
 * organization is ignored.
 *
 * Returns a function that reads a saved result now, and tells if there was
 * one. Use it when the popup closes.
 */
export function useOAuthPopupResult(input: {
  provider: string
  orgSlug: string
  isEnabled: boolean
  onConnected: (connectionId: string) => void
  onError: (error: string) => void
}): () => boolean {
  const { provider, isEnabled } = input
  const accept = (value: unknown): boolean => {
    const parsed = resultSchema.safeParse(value)
    if (!parsed.success || parsed.data.orgSlug !== input.orgSlug) return false
    const { type, connectionId, error } = parsed.data
    if (type === `${provider}-oauth-complete` && connectionId) {
      input.onConnected(connectionId)
      return true
    }
    if (type === `${provider}-oauth-error` && error) {
      input.onError(error)
      return true
    }
    return false
  }
  const acceptSaved = () => {
    const saved = window.localStorage.getItem(storageKey(provider))
    if (!saved) return false
    clearOAuthPopupResult(provider)
    try {
      return accept(JSON.parse(saved))
    } catch {
      // Only the relay page writes this key; ignore a malformed value.
      return false
    }
  }
  const onMessage = useEffectEvent((event: MessageEvent<unknown>) => {
    if (event.origin !== window.location.origin) return
    // The same result is also saved: do not read it a second time.
    if (accept(event.data)) clearOAuthPopupResult(provider)
  })
  const onSaved = useEffectEvent(acceptSaved)

  useEffect(() => {
    if (!isEnabled) return
    const handleMessage = (event: MessageEvent<unknown>) => onMessage(event)
    const handleStorage = (event: StorageEvent) => {
      if (event.key === storageKey(provider)) onSaved()
    }
    onSaved()
    window.addEventListener("message", handleMessage)
    window.addEventListener("storage", handleStorage)
    return () => {
      window.removeEventListener("message", handleMessage)
      window.removeEventListener("storage", handleStorage)
    }
  }, [isEnabled, provider])

  return acceptSaved
}
