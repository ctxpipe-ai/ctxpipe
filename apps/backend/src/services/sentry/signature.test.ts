import { createHmac } from "node:crypto"

import { describe, expect, it } from "vitest"

import { verifySentryWebhookSignature } from "./signature.js"

const clientSecret = "client-secret-fixture"
// Sentry signs the bytes that it sends. A parse and a new serialization would
// change the spaces and the escape.
const rawBody = Buffer.from(
  '{"action": "created", "data": {"issue": {"title": "Caf\\u00e9"}}}',
)
const sign = (body: Buffer, key = clientSecret) =>
  createHmac("sha256", key).update(body).digest("hex")

const verify = (signatureHeader: string | undefined, body = rawBody) =>
  verifySentryWebhookSignature({ rawBody: body, signatureHeader, clientSecret })

describe("verifySentryWebhookSignature", () => {
  it("accepts an HMAC of the raw body", () => {
    expect(verify(sign(rawBody))).toBe(true)
  })

  it("rejects the same JSON with other bytes", () => {
    const serialized = Buffer.from(
      JSON.stringify(JSON.parse(rawBody.toString("utf8"))),
    )
    expect(verify(sign(rawBody), serialized)).toBe(false)
  })

  it.each([
    ["no header", undefined],
    ["an empty header", ""],
    ["a signature with another secret", sign(rawBody, "other")],
  ])("rejects %s", (_name, header) => {
    expect(verify(header)).toBe(false)
  })
})
