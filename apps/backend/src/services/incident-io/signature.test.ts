import { createHmac } from "node:crypto"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { verifyIncidentIoWebhookSignature } from "./signature.js"

const secret = `whsec_${Buffer.from("incident-io-test-key").toString("base64")}`
const rawBody = Buffer.from(
  '{"event_type": "public_incident.incident_updated_v2"}',
)
const now = 1_790_000_000

const sign = (id: string, timestamp: string, body: Buffer = rawBody) =>
  `v1,${createHmac("sha256", Buffer.from("incident-io-test-key"))
    .update(`${id}.${timestamp}.`)
    .update(body)
    .digest("base64")}`

const verify = (
  overrides: Partial<
    Parameters<typeof verifyIncidentIoWebhookSignature>[0]
  > = {},
) =>
  verifyIncidentIoWebhookSignature({
    rawBody,
    id: "msg_1",
    timestamp: String(now),
    signature: sign("msg_1", String(now)),
    secret,
    ...overrides,
  })

describe("verifyIncidentIoWebhookSignature", () => {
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
      verifyIncidentIoWebhookSignature({
        rawBody: Buffer.from('{"event_type":"ping","data":{"success":true}}'),
        id: "msg_loFOjxBNrRLzqYUf",
        timestamp: "1731705121",
        signature: "v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=",
        secret: "whsec_plJ3nmyCDGBKInavdOK15jsl",
      }),
    ).toBe(true)
  })

  it("accepts one good signature in a list", () => {
    expect(
      verify({ signature: `v2,abc v1,AAAA ${sign("msg_1", String(now))}` }),
    ).toBe(true)
  })

  it.each([
    ["another body", { rawBody: Buffer.from("{}") }],
    ["another message id", { id: "msg_2" }],
    ["no id", { id: undefined }],
    ["no timestamp", { timestamp: undefined }],
    ["no signature", { signature: undefined }],
    ["an unsigned version", { signature: "v2,AAAA" }],
    ["a secret with no key", { secret: "whsec_" }],
    ["a secret of another kind", { secret: "incident-io-test-key" }],
  ])("refuses %s", (_name, overrides) => {
    expect(verify(overrides)).toBe(false)
  })

  it.each([
    ["old", now - 301, false],
    ["future", now + 301, false],
    ["recent", now - 299, true],
  ])("checks an %s timestamp", (_name, at, valid) => {
    expect(
      verify({ timestamp: String(at), signature: sign("msg_1", String(at)) }),
    ).toBe(valid)
  })
})
