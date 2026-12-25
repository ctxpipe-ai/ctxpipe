import { createHmac, timingSafeEqual } from "node:crypto"

/**
 * Verify `Sentry-Hook-Signature`: the hex HMAC-SHA256 of the raw body with
 * the client secret of the internal integration as the key. The signature
 * does not cover `Sentry-Hook-Timestamp`, so a check of that header gives no
 * protection against a replay. A replay only queues the same sync again.
 */
export function verifySentryWebhookSignature(input: {
  rawBody: Buffer
  signatureHeader: string | undefined
  clientSecret: string
}): boolean {
  const expected = Buffer.from(
    createHmac("sha256", input.clientSecret)
      .update(input.rawBody)
      .digest("hex"),
    "utf8",
  )
  const actual = Buffer.from(input.signatureHeader ?? "", "utf8")
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}
