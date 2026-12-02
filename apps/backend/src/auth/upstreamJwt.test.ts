import { generateKeyPairSync } from "node:crypto"

import { decodeProtectedHeader } from "jose"
import { describe, expect, it } from "vitest"

import { verifyCodesearchJwt } from "../../../codesearch/src/auth/jwt.js"
import { parseEnv } from "../config/env.js"
import { signUpstreamJwt } from "./upstreamJwt.js"

const AUTH_SECRET = "abcdefghijklmnopqrstuvwxyz123456"

function ed25519Pem() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  return {
    privatePem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
  }
}

const backendEnv = (privatePem?: string) =>
  parseEnv({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://localhost:5432/ctxpipe",
    AUTH_SECRET,
    AUTH_ISSUER: "ctxpipe-test",
    ...(privatePem ? { CODESEARCH_TOKEN_PRIVATE_KEY: privatePem } : {}),
  })

const claims = {
  sub: "org:org_test",
  orgId: "org_test",
  principal: "service" as const,
  workspaceId: "ws_test",
  workspaceRepositoryIds: ["repo_test"],
}

describe("signUpstreamJwt", () => {
  it("signs an EdDSA token with a kid that codesearch verifies with the public key only", async () => {
    const { privatePem, publicPem } = ed25519Pem()
    const token = await signUpstreamJwt({
      env: backendEnv(privatePem.replaceAll("\n", "\\n")),
      audience: "codesearch",
      claims,
    })

    expect(decodeProtectedHeader(token)).toEqual({
      alg: "EdDSA",
      kid: expect.stringMatching(/^[\w-]{43}$/),
    })
    await expect(
      verifyCodesearchJwt({
        env: {
          NODE_ENV: "test",
          PORT: 3001,
          AUTH_ISSUER: "ctxpipe-test",
          CODESEARCH_TOKEN_PUBLIC_KEYS: publicPem,
        },
        authorizationHeader: `Bearer ${token}`,
      }),
    ).resolves.toEqual(claims)
  })

  it("signs HS256 with AUTH_SECRET while the backend has no private key", async () => {
    const token = await signUpstreamJwt({
      env: backendEnv(),
      audience: "codesearch",
      claims,
    })
    expect(decodeProtectedHeader(token)).toEqual({ alg: "HS256" })
  })

  it.each([
    ["text with no key", "not a key"],
    [
      "a key that is not Ed25519",
      generateKeyPairSync("x25519")
        .privateKey.export({ format: "pem", type: "pkcs8" })
        .toString(),
    ],
  ])("refuses a private key that holds %s", (_case, value) => {
    expect(() => backendEnv(value)).toThrow(/CODESEARCH_TOKEN_PRIVATE_KEY/)
  })
})
