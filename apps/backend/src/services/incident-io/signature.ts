import { createHmac, timingSafeEqual } from "node:crypto"

/**
 * The signing secret of a webhook endpoint. incident.io sends its webhooks
 * with Svix, whose secret is `whsec_` and then a base64 key.
 */
export const INCIDENT_IO_SIGNING_SECRET_PATTERN =
  /^whsec_(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/**
 * Verify an incident.io webhook: `webhook-signature` is a list of
 * `v1,<base64>` with a space between the entries. Each one is an HMAC-SHA256
 * of `<webhook-id>.<webhook-timestamp>.<raw body>`. A signature that is more
 * than five minutes old, or from the future, fails (the tolerance of the
 * Svix libraries).
 */
export function verifyIncidentIoWebhookSignature(input: {
  rawBody: Buffer
  id: string | undefined
  timestamp: string | undefined
  signature: string | undefined
  secret: string
}): boolean {
  const { id, timestamp, signature, secret } = input
  if (!id || !signature || !timestamp || !/^\d{1,12}$/.test(timestamp))
    return false
  if (!INCIDENT_IO_SIGNING_SECRET_PATTERN.test(secret)) return false
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 5 * 60) return false
  const expected = createHmac(
    "sha256",
    Buffer.from(secret.slice("whsec_".length), "base64"),
  )
    .update(`${id}.${timestamp}.`)
    .update(input.rawBody)
    .digest()
  return signature.split(" ").some((entry) => {
    if (!entry.startsWith("v1,")) return false
    const given = Buffer.from(entry.slice("v1,".length), "base64")
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
}
