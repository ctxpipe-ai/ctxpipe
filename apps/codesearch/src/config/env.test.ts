import { generateKeyPairSync } from "node:crypto"

import { describe, expect, it } from "vitest"

import { parseEnv } from "./env.js"

const publicPem = (type: "ed25519" | "x25519") =>
  generateKeyPairSync(type as "ed25519")
    .publicKey.export({ format: "pem", type: "spki" })
    .toString()
const PUBLIC_KEY = publicPem("ed25519")

describe("parseEnv token keys", () => {
  it("starts with the public keys and no AUTH_SECRET", () => {
    expect(
      parseEnv({ CODESEARCH_TOKEN_PUBLIC_KEYS: PUBLIC_KEY })
        .CODESEARCH_TOKEN_PUBLIC_KEYS,
    ).toBe(PUBLIC_KEY)
  })

  it("refuses to start with neither the public keys nor AUTH_SECRET", () => {
    expect(() => parseEnv({})).toThrow(/CODESEARCH_TOKEN_PUBLIC_KEYS/)
  })

  it.each([
    ["text with no key", "not a key"],
    ["a key that is not Ed25519", publicPem("x25519")],
  ])("refuses public keys that hold %s", (_case, value) => {
    expect(() => parseEnv({ CODESEARCH_TOKEN_PUBLIC_KEYS: value })).toThrow(
      /CODESEARCH_TOKEN_PUBLIC_KEYS/,
    )
  })
})
