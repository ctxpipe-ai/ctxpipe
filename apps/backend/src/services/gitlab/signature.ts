import { createHmac, timingSafeEqual } from "node:crypto"

/** The form of a signing token: `whsec_`, then base64. */
export const GITLAB_SIGNING_TOKEN = /^whsec_[A-Za-z0-9+/]{16,}={0,2}$/

/** The signing token of the webhook of one project or group. */
export type GitlabSigningToken = { path: string; token: string }

type GitlabWebhookSignature = {
  id: string
  timestamp: string
  signatures: Buffer[]
}

/**
 * The parts of the signature headers of a delivery that can be good: an id, a
 * time less than five minutes ago, and one signature or more in the
 * `v1,<base64>` form. Else undefined: refuse the delivery before you read a
 * secret.
 */
export function readGitlabWebhookSignature(
  header: (name: string) => string | undefined,
): GitlabWebhookSignature | undefined {
  const id = header("webhook-id")
  const timestamp = header("webhook-timestamp")
  if (!id || !timestamp || !/^\d+$/.test(timestamp)) return undefined
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 5 * 60) return undefined
  const signatures = (header("webhook-signature") ?? "")
    .split(" ")
    .filter((part) => part.startsWith("v1,"))
    .map((part) => Buffer.from(part.slice("v1,".length), "base64"))
    .filter((signature) => signature.length === 32)
  return signatures.length ? { id, timestamp, signatures } : undefined
}

/**
 * Verify a delivery of GitLab (the Standard Webhooks form): an HMAC-SHA256 of
 * `<webhook-id>.<webhook-timestamp>.<raw body>`. Gives the paths of the
 * projects and groups whose token made one of its signatures: none for a
 * delivery that is not good.
 */
export function verifyGitlabWebhookSignature(
  { id, timestamp, signatures }: GitlabWebhookSignature,
  rawBody: Buffer,
  signingTokens: readonly GitlabSigningToken[],
): string[] {
  const good = signingTokens.filter(({ token }) => {
    const expected = createHmac(
      "sha256",
      Buffer.from(token.replace(/^whsec_/, ""), "base64"),
    )
      .update(`${id}.${timestamp}.`)
      .update(rawBody)
      .digest()
    return signatures.some((actual) => timingSafeEqual(actual, expected))
  })
  return good.map(({ path }) => path)
}
