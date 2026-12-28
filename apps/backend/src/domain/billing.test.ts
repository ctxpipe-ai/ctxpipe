import { createHmac } from "node:crypto"

import { afterEach, describe, expect, it, vi } from "vitest"

import { parseEnv } from "../config/env.js"
import {
  billingKey,
  billingPlanSignature,
  billingSettings,
  billingStartUrl,
  isSignedPlanRequest,
} from "./billing.js"

const secret = "0123456789abcdef".repeat(4)
const url = "https://billing.example.test"

afterEach(() => {
  vi.useRealTimers()
})

describe("billing settings", () => {
  const base = {
    DATABASE_URL: "postgresql://localhost/test",
    AUTH_SECRET: "x".repeat(32),
  }

  it("is off with both variables unset, and on with both set", () => {
    expect(billingSettings(parseEnv(base))).toBeNull()
    expect(
      billingSettings(
        parseEnv({ ...base, BILLING_URL: url, BILLING_SECRET: secret }),
      ),
    ).toEqual({ url, secret })
  })

  it.each([
    { BILLING_URL: url },
    { BILLING_SECRET: secret },
    { BILLING_URL: url, BILLING_SECRET: "short" },
    { BILLING_URL: url, BILLING_SECRET: "🔑".repeat(31) },
  ])("stops the start with %o", (settings) => {
    expect(() => parseEnv({ ...base, ...settings })).toThrow(/BILLING_SECRET/)
  })
})

// The billing service has the same vectors in its tests.
describe("the test vectors of the contract", () => {
  it("derives one key for each use", () => {
    expect(billingKey(secret, "ctxpipe-billing-link-v1").toString("hex")).toBe(
      "ee69c5fbbf02cd8266a35008c09337f80efddce660c9b6f3c38c364f42ceab4e",
    )
    expect(billingKey(secret, "ctxpipe-billing-plan-v1").toString("hex")).toBe(
      "f624ae0e9a0523b80ad6290938edfb73af640ba31bd204759d2f6a4629b93e3f",
    )
  })

  it("signs a plan request", () => {
    expect(
      billingPlanSignature(secret, {
        timestamp: "1800000000",
        method: "PUT",
        path: "/api/v1/webhook/billing/organizations/org_example",
        rawBody: '{"v":1}',
      }),
    ).toBe("20c8fc39789d1a04d28ed112e4a94e5002b08c02c85d8d0be65c18a3cc6966a0")
  })
})

describe("isSignedPlanRequest", () => {
  const signedAt = 1_800_000_000
  const request = {
    timestamp: String(signedAt),
    method: "PUT",
    path: "/api/v1/webhook/billing/organizations/org_example",
    rawBody: new TextEncoder().encode("{}"),
  }
  const signature = billingPlanSignature(secret, request)

  it.each([
    [300, true],
    [301, false],
    [-300, true],
    [-301, false],
  ])("%i seconds after the signature: %s", (seconds, valid) => {
    vi.useFakeTimers({ now: (signedAt + seconds) * 1000 })
    expect(isSignedPlanRequest(secret, { ...request, signature })).toBe(valid)
  })

  it("refuses another path, method, body or secret, and a missing header", () => {
    vi.useFakeTimers({ now: signedAt * 1000 })
    const signed = { ...request, signature }
    expect(isSignedPlanRequest(secret, signed)).toBe(true)
    for (const other of [
      { path: "/api/v1/webhook/billing/organizations/org_other" },
      { method: "POST" },
      { rawBody: new TextEncoder().encode("[]") },
      { timestamp: undefined },
      { signature: undefined },
      { signature: "00" },
    ])
      expect(isSignedPlanRequest(secret, { ...signed, ...other })).toBe(false)
    expect(isSignedPlanRequest("y".repeat(64), signed)).toBe(false)
  })
})

describe("billingStartUrl", () => {
  it("signs the payload part with the link key", () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 })
    const link = {
      organizationId: "org_example",
      organizationName: "Žluťoučký & Co",
      email: "owner@example.com",
      ref: null,
      returnUrl: "https://app.example.test/acme/organization/settings",
    }
    const start = new URL(billingStartUrl({ url: `${url}/`, secret }, link))
    expect(start.origin + start.pathname).toBe(`${url}/start`)
    const [payload = "", signature] = (
      start.searchParams.get("token") ?? ""
    ).split(".")
    expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toEqual({
      v: 1,
      ...link,
      exp: 1_800_000_120,
    })
    expect(signature).toBe(
      createHmac("sha256", billingKey(secret, "ctxpipe-billing-link-v1"))
        .update(payload)
        .digest("base64url"),
    )
  })
})
