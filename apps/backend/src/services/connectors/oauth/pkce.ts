import { createHash, randomBytes } from "node:crypto"

import { OAUTH_FLOW_MAX_AGE_MS } from "./state.js"

export function pkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString("base64url")
  return {
    codeVerifier,
    codeChallenge: createHash("sha256")
      .update(codeVerifier)
      .digest("base64url"),
  }
}

/** The cookie value: the nonce of the signed state, then the verifier. */
export function serializePkceCookie(input: {
  nonce: string
  codeVerifier: string
}): string {
  return `${input.nonce}.${input.codeVerifier}`
}

/** The verifier, when the value is from the flow with this nonce. */
export function parsePkceCookie(
  value: string | undefined,
  nonce: string,
): string | undefined {
  const prefix = `${nonce}.`
  return value?.startsWith(prefix)
    ? value.slice(prefix.length) || undefined
    : undefined
}

/**
 * The HttpOnly cookie that keeps the PKCE verifier of one connector. The
 * nonce in its value lets the callback accept only the browser that started
 * this flow. The browser sends the cookie only to the path of the redirect
 * URI.
 */
export function pkceCookie(name: string, redirectUri: string) {
  const { pathname, protocol } = new URL(redirectUri)
  const header = (value: string, maxAgeSeconds: number) =>
    [
      `${name}=${value}`,
      `Path=${pathname}`,
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAgeSeconds}`,
      ...(protocol === "https:" ? ["Secure"] : []),
    ].join("; ")
  return {
    set: (input: { nonce: string; codeVerifier: string }) =>
      header(serializePkceCookie(input), OAUTH_FLOW_MAX_AGE_MS / 1000),
    clear: () => header("", 0),
  }
}

/** The verifier of the flow with this nonce, from a `Cookie` header. */
export function pkceVerifierFromHeader(
  name: string,
  cookieHeader: string | undefined,
  nonce: string,
): string | undefined {
  for (const part of cookieHeader?.split(";") ?? []) {
    const cookie = part.trim()
    // One name can have more than one cookie, each with its own path.
    const verifier = cookie.startsWith(`${name}=`)
      ? parsePkceCookie(cookie.slice(name.length + 1), nonce)
      : undefined
    if (verifier) return verifier
  }
  return undefined
}
