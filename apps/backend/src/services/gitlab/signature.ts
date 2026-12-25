import { createHmac, timingSafeEqual } from "node:crypto"

/** The form of a signing token: `whsec_`, then base64. */
export const GITLAB_SIGNING_TOKEN = /^whsec_[A-Za-z0-9+/]{16,}={0,2}$/

/**
 * Verify `webhook-signature` of GitLab (the Standard Webhooks form): an
 * HMAC-SHA256 of `<webhook-id>.<webhook-timestamp>.<raw body>`, in base64
 * after `v1,`. The header can hold more than one signature, with a space
 * between them. The delivery is good when one of `signingTokens` made one of
 * the signatures, less than five minutes ago.
 */
export function verifyGitlabWebhookSignature(input: {
  rawBody: Buffer
  id: string | undefined
  timestamp: string | undefined
  signatureHeader: string | undefined
  signingTokens: readonly string[]
}): boolean {
  const { id, timestamp } = input
  if (!id || !timestamp || !/^\d+$/.test(timestamp)) return false
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 5 * 60) return false
  const signatures = (input.signatureHeader ?? "")
    .split(" ")
    .filter((part) => part.startsWith("v1,"))
    .map((part) => Buffer.from(part.slice("v1,".length), "base64"))
    .filter((signature) => signature.length === 32)
  // Hash the body only for a delivery that can be good.
  if (!signatures.length) return false
  return input.signingTokens.some((token) => {
    const expected = createHmac(
      "sha256",
      Buffer.from(token.replace(/^whsec_/, ""), "base64"),
    )
      .update(`${id}.${timestamp}.`)
      .update(input.rawBody)
      .digest()
    return signatures.some((actual) => timingSafeEqual(actual, expected))
  })
}
