import { runInNewContext } from "node:vm"

import { describe, expect, it, vi } from "vitest"
import { z } from "zod"

import {
  createLinearOAuthState,
  verifyLinearOAuthState,
} from "../../linear/oauth-state.js"
import {
  createPagerdutyOAuthState,
  verifyPagerdutyOAuthState,
} from "../../pagerduty/oauth-state.js"
import { pkceCookie, pkcePair, pkceVerifierFromHeader } from "./pkce.js"
import { oauthRelayResponse } from "./relay.js"
import { connectorOAuthState, signedOAuthState } from "./state.js"

const authSecret = "oauth-state-secret"
const flow = { authSecret, orgId: "org_1", orgSlug: "acme", userId: "user_1" }

describe("the signed state of a connector", () => {
  it("is refused by another provider with the same shape and key", () => {
    const linear = createLinearOAuthState(flow)
    const pagerduty = createPagerdutyOAuthState(flow).state

    expect(verifyLinearOAuthState({ authSecret, state: linear })).toBeDefined()
    expect(
      verifyPagerdutyOAuthState({ authSecret, state: pagerduty }),
    ).toBeDefined()
    expect(
      verifyLinearOAuthState({ authSecret, state: pagerduty }),
    ).toBeUndefined()
    expect(
      verifyPagerdutyOAuthState({ authSecret, state: linear }),
    ).toBeUndefined()
  })

  it("shows no id to the provider", () => {
    const { state } = connectorOAuthState("example").create({
      ...flow,
      connectionId: "con_1",
    })
    const readable = Buffer.from(state.split(".")[0] ?? "", "base64url")
    expect(readable.toString()).not.toMatch(/org_1|acme|user_1|con_1/)
  })

  it("refuses the readable form of an earlier release", () => {
    const old = signedOAuthState("example", z.looseObject({})).sign(
      {
        orgId: "org_1",
        orgSlug: "acme",
        userId: "user_1",
        nonce: "n1",
        exp: Date.now() + 60_000,
      },
      authSecret,
    )
    expect(
      connectorOAuthState("example").verify({ authSecret, state: old }),
    ).toBeUndefined()
  })

  it("ends 10 minutes after its start", () => {
    const provider = connectorOAuthState("example")
    const { state } = provider.create({ ...flow, now: 1_000 })
    const verify = (now: number) => provider.verify({ authSecret, state, now })
    expect(verify(600_999)).toMatchObject({ orgId: "org_1", userId: "user_1" })
    expect(verify(601_000)).toBeUndefined()
  })
})

describe("the PKCE cookie of a connector", () => {
  const callback =
    "https://app.example.com/api/v1/integrations/example/callback"

  it("goes only to the callback path, over HTTPS, and not to scripts", () => {
    const { codeVerifier } = pkcePair()
    const cookie = pkceCookie("example_pkce", callback)
    expect(cookie.set({ nonce: "n1", codeVerifier })).toBe(
      `example_pkce=n1.${codeVerifier}; Path=/api/v1/integrations/example/callback; HttpOnly; SameSite=Lax; Max-Age=600; Secure`,
    )
    expect(cookie.clear()).toContain("Max-Age=0")
    expect(
      pkceCookie("example_pkce", callback.replace("https", "http")).clear(),
    ).not.toContain("Secure")
  })

  it("gives the verifier of the flow with the same nonce only", () => {
    const header =
      "a=b; example_pkce=old.v0; example_pkce=n1.v1; other_pkce=n2.v2"
    expect(pkceVerifierFromHeader("example_pkce", header, "n1")).toBe("v1")
    expect(pkceVerifierFromHeader("example_pkce", header, "n2")).toBeUndefined()
    expect(
      pkceVerifierFromHeader("example_pkce", undefined, "n1"),
    ).toBeUndefined()
  })
})

describe("the popup relay page", () => {
  async function run(result: { connectionId: string } | { error: string }) {
    const response = oauthRelayResponse({
      provider: "example",
      label: "Example",
      baseUrl: "https://app.example.com/base",
      orgSlug: "acme",
      result,
    })
    const html = await response.text()
    const scripts = [...html.matchAll(/<script>(.*?)<\/script>/gs)]
    const postMessage = vi.fn()
    const setItem = vi.fn()
    const close = vi.fn()
    runInNewContext(scripts[0]?.[1] ?? "", {
      window: { opener: { postMessage }, close },
      localStorage: { setItem },
    })
    return { response, scripts, postMessage, setItem, close }
  }

  it("gives the result to its own origin and closes", async () => {
    const page = await run({ connectionId: "con_1" })
    const result = {
      type: "example-oauth-complete",
      orgSlug: "acme",
      connectionId: "con_1",
    }
    expect(page.postMessage).toHaveBeenCalledWith(
      result,
      "https://app.example.com",
    )
    expect(page.setItem).toHaveBeenCalledWith(
      "example-setup-result",
      JSON.stringify(result),
    )
    expect(page.close).toHaveBeenCalled()
    expect(page.response.headers.get("cache-control")).toBe("no-store")
  })

  it("keeps an error of the provider inside the script as data", async () => {
    const error = "</script><script>alert(1)</script>"
    const page = await run({ error })
    expect(page.scripts).toHaveLength(1)
    expect(page.postMessage.mock.calls[0]?.[0]).toMatchObject({
      type: "example-oauth-error",
      error,
    })
  })
})
