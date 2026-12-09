import { type KeyObject, sign } from "node:crypto"

/**
 * An early-access invite token as the CRM makes it (CTX-1987):
 * `v1.<payload>.<sig>`, where the payload is base64url of the JSON text and
 * the signature is Ed25519 over the ASCII bytes of `v1.<payload>`. A test
 * gives the private key of a key pair that it made itself: no private key is
 * in the repo.
 */
export function signInviteToken(json: string, privateKey: KeyObject): string {
  const payload = Buffer.from(json).toString("base64url")
  const signature = sign(
    null,
    Buffer.from(`v1.${payload}`, "ascii"),
    privateKey,
  )
  return `v1.${payload}.${signature.toString("base64url")}`
}

/** The public key as `EARLY_ACCESS_INVITE_PUBLIC_KEYS` holds it: base64 SPKI DER. */
export function spkiBase64(publicKey: KeyObject): string {
  return publicKey.export({ format: "der", type: "spki" }).toString("base64")
}
