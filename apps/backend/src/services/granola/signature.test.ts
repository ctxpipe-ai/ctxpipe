import { createHmac } from "node:crypto"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { verifyGranolaWebhookSignature } from "./signature.js"

const secret = `whsec_${Buffer.from("granola-test-key").toString("base64")}`
const rawBody = Buffer.from('{"event_type": "note.edited"}')
const now = 1_790_000_000

const sign = (timestamp: string) =>
  `v1,${createHmac("sha256", Buffer.from("granola-test-key"))
    .update(`msg_1.${timestamp}.`)
    .update(rawBody)
    .digest("base64")}`

const verify = (
  overrides: Partial<Parameters<typeof verifyGranolaWebhookSignature>[0]> = {},
) =>
  verifyGranolaWebhookSignature({
    rawBody,
    id: "msg_1",
    timestamp: String(now),
    signature: sign(String(now)),
    secret,
    ...overrides,
  })

describe("verifyGranolaWebhookSignature", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: now * 1000 })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("accepts the example of the Svix docs", () => {
    // https://docs.svix.com/receiving/verifying-payloads/how-manual
    vi.setSystemTime(1_731_705_121_000)
    expect(
      verifyGranolaWebhookSignature({
        rawBody: Buffer.from('{"event_type":"ping","data":{"success":true}}'),
        id: "msg_loFOjxBNrRLzqYUf",
        timestamp: "1731705121",
        signature: "v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=",
        secret: "whsec_plJ3nmyCDGBKInavdOK15jsl",
      }),
    ).toBe(true)
  })

  it("accepts one good signature in a list", () => {
    expect(verify({ signature: `v2,abc v1,AAAA ${sign(String(now))}` })).toBe(
      true,
    )
  })

  it.each([
    ["another body", { rawBody: Buffer.from("{}") }],
    ["another message id", { id: "msg_2" }],
    ["no id", { id: undefined }],
    ["no timestamp", { timestamp: undefined }],
    ["no signature", { signature: undefined }],
    ["an unsigned version", { signature: "v2,AAAA" }],
    ["a secret with no key", { secret: "whsec_" }],
    ["a secret of another kind", { secret: "granola-test-key" }],
  ])("refuses %s", (_name, overrides) => {
    expect(verify(overrides)).toBe(false)
  })

  it.each([
    ["old", now - 301, false],
    ["future", now + 301, false],
    ["recent", now - 299, true],
  ])("checks an %s timestamp", (_name, at, valid) => {
    expect(verify({ timestamp: String(at), signature: sign(String(at)) })).toBe(
      valid,
    )
  })
})
