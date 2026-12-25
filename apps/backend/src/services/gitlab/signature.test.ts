import { createHmac } from "node:crypto"

import { describe, expect, it } from "vitest"

import { verifyGitlabWebhookSignature } from "./signature.js"

const key = Buffer.from("0123456789abcdef0123456789abcdef")
const token = `whsec_${key.toString("base64")}`
const body = '{"object_kind":"push"}'

/** A delivery that GitLab signs with `key`, with the changes of the test. */
function delivery(change: { ageSeconds?: number; header?: string } = {}) {
  const id = "f5e5f430-f57b-4e6e-9fac-d9128cd7232f"
  const timestamp = String(
    Math.floor(Date.now() / 1000) - (change.ageSeconds ?? 0),
  )
  const signature = createHmac("sha256", key)
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64")
  return {
    rawBody: Buffer.from(body),
    id,
    timestamp,
    signatureHeader: change.header ?? `v1,${signature}`,
    signingTokens: [token],
  }
}

describe("verifyGitlabWebhookSignature", () => {
  it("accepts the signature of one of the signing tokens, also next to another signature", () => {
    const good = delivery()
    expect(verifyGitlabWebhookSignature(good)).toBe(true)
    expect(
      verifyGitlabWebhookSignature({
        ...good,
        signatureHeader: `v1,b3RoZXI= ${good.signatureHeader}`,
        signingTokens: [`whsec_${"A".repeat(44)}`, token],
      }),
    ).toBe(true)
  })

  it("refuses a changed body, id or time, an old delivery, and a missing signature or token", () => {
    const good = delivery()
    for (const bad of [
      { ...good, rawBody: Buffer.from(`${body} `) },
      { ...good, id: "another-id" },
      { ...good, timestamp: String(Number(good.timestamp) + 1) },
      { ...good, timestamp: undefined },
      delivery({ ageSeconds: 6 * 60 }),
      delivery({ header: "" }),
      delivery({ header: "v1," }),
      { ...good, signingTokens: [] },
      { ...good, signingTokens: [`whsec_${"A".repeat(44)}`] },
    ])
      expect(verifyGitlabWebhookSignature(bad)).toBe(false)
  })
})
