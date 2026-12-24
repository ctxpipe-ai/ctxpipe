import { describe, expect, it } from "vitest"

import { redirectTarget } from "./oauth-request"

describe("redirectTarget", () => {
  it("gives the host of a web redirect, without the path", () => {
    expect(redirectTarget("https://claude.ai/api/mcp/auth_callback")).toBe(
      "claude.ai",
    )
  })

  it("gives localhost without the port for a local callback", () => {
    expect(redirectTarget("http://localhost:53682/callback")).toBe("localhost")
  })

  it("keeps the scheme of an app redirect, because it names the app", () => {
    expect(redirectTarget("cursor://anysphere.cursor-mcp/oauth/callback")).toBe(
      "cursor://anysphere.cursor-mcp",
    )
  })

  it("gives the scheme alone when an app redirect has no host", () => {
    expect(redirectTarget("com.example.app:/oauth")).toBe("com.example.app")
  })

  it("gives null when the request has no redirect or a bad one", () => {
    expect(redirectTarget(null)).toBeNull()
    expect(redirectTarget("not a url")).toBeNull()
  })
})
