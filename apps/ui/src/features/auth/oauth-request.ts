/**
 * The place that the browser goes back to after an allow or a deny of an
 * OAuth request: the host of its redirect URI. A URI with an app scheme (not
 * http or https) keeps its scheme, because the scheme names the app. Better
 * Auth checks the URI against the registered client before it signs the
 * request.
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
