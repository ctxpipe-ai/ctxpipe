import { createHmac, timingSafeEqual } from "node:crypto"

/**
 * The digest of an `X-Hub-Signature` header that can be good
 * (`sha256=<64 hex digits>`), else undefined: refuse the delivery before you
 * read a secret.
 */
export function readBitbucketSignature(
  header: string | undefined,
): Buffer | undefined {
  const digest = /^sha256=([0-9a-f]{64})$/i.exec(header ?? "")?.[1]
  return digest ? Buffer.from(digest, "hex") : undefined
}

/** True when `secret` made the HMAC-SHA256 of the raw body. */
export function verifyBitbucketSignature(
  signature: Buffer,
  rawBody: Buffer,
  secret: string,
): boolean {
  return timingSafeEqual(
    signature,
    createHmac("sha256", secret).update(rawBody).digest(),
  )
}
