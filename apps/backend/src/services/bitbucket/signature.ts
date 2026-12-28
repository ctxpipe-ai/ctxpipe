import { createHmac, timingSafeEqual } from "node:crypto"

/** The secret of the webhook of one workspace or repository. */
export type BitbucketWebhookSecret = { path: string; secret: string }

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

/**
 * Verify a delivery of Bitbucket: an HMAC-SHA256 of the raw body. Gives the
 * paths of the workspaces and repositories whose secret made it: none for a
 * delivery that is not good.
 */
export function verifyBitbucketSignature(
  signature: Buffer,
  rawBody: Buffer,
  secrets: readonly BitbucketWebhookSecret[],
): string[] {
  return secrets
    .filter(({ secret }) =>
      timingSafeEqual(
        signature,
        createHmac("sha256", secret).update(rawBody).digest(),
      ),
    )
    .map(({ path }) => path)
}
