type OAuthRelayResult = { connectionId: string } | { error: string }

/** JSON that is safe inside a `<script>` element. */
const scriptJson = (value: unknown) =>
  JSON.stringify(value).replaceAll("<", "\\u003c")

/**
 * The page for a state that is not valid: it is too old, or it is from another
 * person or from an earlier release. No result goes to the setup dialog,
 * because nothing in such a request is proven.
 */
export function oauthInvalidStateResponse(label: string): Response {
  const title = `This ${label} sign-in is not valid any more`
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>${title}</title><p>${title}. Close this window, then connect ${label} again.</p>`,
    {
      status: 400,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  )
}

/**
 * The page that ends an OAuth popup. It gives the result to the page that
 * opened the popup, in a message and in `localStorage`, and closes itself.
 * `useOAuthPopupResult` of the UI reads both.
 */
export function oauthRelayResponse(input: {
  /** The connection type. It names the message and the storage key. */
  provider: string
  /** The product name that the person sees. */
  label: string
  /** The URL of this deployment. Only a page of its origin gets the message. */
  baseUrl: string
  orgSlug: string
  result: OAuthRelayResult
  /** The page to show when the browser does not let the popup close. */
  fallbackPath?: string
  setCookie?: string
}): Response {
  const { provider, label, result } = input
  const connected = "connectionId" in result
  const outcome = connected
    ? `${label} connected`
    : `${label} authorization failed`
  const message = scriptJson({
    type: `${provider}-oauth-${connected ? "complete" : "error"}`,
    orgSlug: input.orgSlug,
    ...result,
  })
  const fallback = input.fallbackPath
    ? `;setTimeout(()=>window.location.replace(${scriptJson(input.fallbackPath)}),500)`
    : ""
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>${outcome}</title><script>const result=${message};try{window.opener?.postMessage(result,${scriptJson(new URL(input.baseUrl).origin)});localStorage.setItem(${scriptJson(`${provider}-setup-result`)},JSON.stringify(result))}catch{}finally{window.close()}${fallback}</script><p>${outcome}. You can close this window.</p>`,
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        ...(input.setCookie ? { "set-cookie": input.setCookie } : {}),
      },
    },
  )
}
