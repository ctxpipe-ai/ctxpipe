import { generateKeyPairSync } from "node:crypto"

import { calculateJwkThumbprint, exportJWK, importPKCS8, SignJWT } from "jose"
import { describe, expect, it } from "vitest"

import { createApp } from "../app/app.js"
import type { Env } from "../config/env.js"
import {
  checkoutKeyFromAuth,
  indexCheckoutFromAuth,
  type VerifiedToken,
  verifyCodesearchJwt,
} from "./jwt.js"

const env: Env = {
  NODE_ENV: "test",
  PORT: 3001,
  AUTH_SECRET: "test-secret-that-is-at-least-32-characters",
  AUTH_ISSUER: "ctxpipe-test",
  AUTH_TOKEN_AUDIENCE_CODESEARCH: "codesearch",
}

async function signToken(
  workspaceId?: string,
  claims: Record<string, unknown> = {},
): Promise<string> {
  return new SignJWT({
    orgId: "org_test",
    principal: "service",
    ...(workspaceId ? { workspaceId } : {}),
    ...claims,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject("repo:repo_test")
    .setIssuer("ctxpipe-test")
    .setAudience("codesearch")
    .setExpirationTime("5m")
    .sign(new TextEncoder().encode(env.AUTH_SECRET))
}

describe("checkoutKeyFromAuth", () => {
  it("rejects an unbound workspace token at the native HTTP boundary", async () => {
    const response = await createApp(env).request("/search", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${await signToken("ws_alpha")}`,
      },
      body: JSON.stringify({ Q: "anything" }),
    })
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: "Unauthorized" })
  })
  it("rejects a Workspace token with the old claim at the native HTTP boundary", async () => {
    const response = await createApp(env).request("/search", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${await signToken("ws_alpha", {
          workspaceRevisions: [
            { repositoryId: "repo_linked", sha: "c".repeat(40) },
          ],
        })}`,
      },
      body: JSON.stringify({ Q: "anything" }),
    })
    expect(response.status).toBe(401)
  })
  it("uses the default checkout for a verified legacy JWT without workspaceId", async () => {
    const auth = await verifyCodesearchJwt({
      env,
      authorizationHeader: `Bearer ${await signToken()}`,
    })

    expect(auth).not.toBeNull()
    expect(checkoutKeyFromAuth(auth as VerifiedToken)).toBe("default")
  })

  it("returns null when the JWT omits orgId", async () => {
    const token = await new SignJWT({
      principal: "service",
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("repo:repo_test")
      .setIssuer("ctxpipe-test")
      .setAudience("codesearch")
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(env.AUTH_SECRET))

    await expect(
      verifyCodesearchJwt({
        env,
        authorizationHeader: `Bearer ${token}`,
      }),
    ).resolves.toBeNull()
  })

  it("rejects a legacy workspace token that lists no repository", async () => {
    await expect(
      verifyCodesearchJwt({
        env,
        authorizationHeader: `Bearer ${await signToken("ws_alpha", { legacyWorkspace: true })}`,
      }),
    ).resolves.toBeNull()
  })

  it("maps a Workspace token to the published checkout of each linked repository in its own org only", async () => {
    const auth = (await verifyCodesearchJwt({
      env,
      authorizationHeader: `Bearer ${await signToken("ws_alpha", { workspaceRepositoryIds: ["repo_linked"] })}`,
    })) as VerifiedToken
    expect(auth.orgId).toBe("org_test")
    expect(auth.workspaceRepositoryIds).toEqual(["repo_linked"])
    const published = `rev:${"b".repeat(40)}`

    expect(checkoutKeyFromAuth(auth, "repo_linked", published)).toBe(published)
    expect(() => checkoutKeyFromAuth(auth, "repo_other", published)).toThrow(
      expect.objectContaining({ status: 403 }),
    )
    // A write path gives no published key: a Workspace token cannot write.
    expect(() => checkoutKeyFromAuth(auth, "repo_linked")).toThrow(
      expect.objectContaining({ status: 403 }),
    )
    expect(() =>
      indexCheckoutFromAuth(auth, "repo_linked", "c".repeat(40)),
    ).toThrow(expect.objectContaining({ status: 403 }))
  })

  it.each([
    [
      "the old Workspace claim",
      "ws_alpha",
      {
        workspaceRevisions: [
          { repositoryId: "repo_linked", sha: "c".repeat(40) },
        ],
      },
    ],
    [
      "both Workspace claim shapes",
      "ws_alpha",
      {
        workspaceRepositoryIds: ["repo_linked"],
        workspaceRevisions: [
          { repositoryId: "repo_linked", sha: "c".repeat(40) },
        ],
      },
    ],
    [
      "repository ids without a Workspace",
      undefined,
      { workspaceRepositoryIds: ["repo_linked"] },
    ],
    ["an empty repository list", "ws_alpha", { workspaceRepositoryIds: [] }],
    [
      "a run revision and a Workspace",
      "ws_alpha",
      {
        workspaceRepositoryIds: ["repo_linked"],
        repositoryRevisions: [
          { repositoryId: "repo_linked", sha: "c".repeat(40) },
        ],
      },
    ],
  ])("rejects a token with %s", async (_case, workspaceId, claims) => {
    await expect(
      verifyCodesearchJwt({
        env,
        authorizationHeader: `Bearer ${await signToken(workspaceId, claims)}`,
      }),
    ).resolves.toBeNull()
  })

  it("keeps an ingestion run token on its own revision", async () => {
    const sha = "d".repeat(40)
    const auth = (await verifyCodesearchJwt({
      env,
      authorizationHeader: `Bearer ${await signToken(undefined, {
        repositoryRevisions: [{ repositoryId: "repo_run", sha }],
      })}`,
    })) as VerifiedToken
    expect(checkoutKeyFromAuth(auth, "repo_run", "rev:other")).toBe(
      `rev:${sha}`,
    )
    expect(indexCheckoutFromAuth(auth, "repo_run", sha)).toBe(`rev:${sha}`)
  })
})

function ed25519Pem(): { privatePem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  return {
    privatePem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
  }
}

async function signEdDsa(
  privatePem: string,
  header: { kid?: string } = {},
): Promise<string> {
  const key = await importPKCS8(privatePem, "EdDSA", { extractable: true })
  const kid = header.kid ?? (await calculateJwkThumbprint(await exportJWK(key)))
  return new SignJWT({ orgId: "org_test", principal: "service" })
    .setProtectedHeader({ alg: "EdDSA", kid })
    .setSubject("repo:repo_test")
    .setIssuer("ctxpipe-test")
    .setAudience("codesearch")
    .setExpirationTime("5m")
    .sign(key)
}

describe("verifyCodesearchJwt with the public keys", () => {
  const current = ed25519Pem()
  const next = ed25519Pem()
  const keyEnv: Env = {
    NODE_ENV: "test",
    PORT: 3001,
    AUTH_ISSUER: "ctxpipe-test",
    AUTH_TOKEN_AUDIENCE_CODESEARCH: "codesearch",
    CODESEARCH_TOKEN_PUBLIC_KEYS: `${next.publicPem}\n${current.publicPem}`,
  }

  it("accepts an EdDSA token whose kid names a configured public key", async () => {
    for (const { privatePem } of [current, next]) {
      const auth = await verifyCodesearchJwt({
        env: keyEnv,
        authorizationHeader: `Bearer ${await signEdDsa(privatePem)}`,
      })
      expect(auth).toMatchObject({ sub: "repo:repo_test", orgId: "org_test" })
    }
  })

  it("accepts public keys whose line breaks are written as \\n", async () => {
    const auth = await verifyCodesearchJwt({
      env: {
        ...keyEnv,
        CODESEARCH_TOKEN_PUBLIC_KEYS: current.publicPem.replaceAll("\n", "\\n"),
      },
      authorizationHeader: `Bearer ${await signEdDsa(current.privatePem)}`,
    })
    expect(auth).not.toBeNull()
  })

  it("rejects an EdDSA token from a key that is not configured", async () => {
    await expect(
      verifyCodesearchJwt({
        env: keyEnv,
        authorizationHeader: `Bearer ${await signEdDsa(ed25519Pem().privatePem)}`,
      }),
    ).rejects.toThrow()
  })

  it("rejects an EdDSA token whose kid names another configured key", async () => {
    const kid = await calculateJwkThumbprint(
      await exportJWK(
        await importPKCS8(next.privatePem, "EdDSA", { extractable: true }),
      ),
    )
    await expect(
      verifyCodesearchJwt({
        env: keyEnv,
        authorizationHeader: `Bearer ${await signEdDsa(current.privatePem, { kid })}`,
      }),
    ).rejects.toThrow()
  })

  it("rejects an HS256 token signed with the public key as its secret", async () => {
    const token = await new SignJWT({ orgId: "org_test", principal: "service" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("repo:repo_test")
      .setIssuer("ctxpipe-test")
      .setAudience("codesearch")
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(current.publicPem))
    await expect(
      verifyCodesearchJwt({
        env: keyEnv,
        authorizationHeader: `Bearer ${token}`,
      }),
    ).rejects.toThrow()
  })

  it("rejects an HS256 token signed with AUTH_SECRET when codesearch has no AUTH_SECRET", async () => {
    await expect(
      verifyCodesearchJwt({
        env: keyEnv,
        authorizationHeader: `Bearer ${await signToken()}`,
      }),
    ).rejects.toThrow()
  })

  it("accepts both token kinds while codesearch has AUTH_SECRET and the public keys", async () => {
    const both = { ...keyEnv, AUTH_SECRET: env.AUTH_SECRET }
    for (const token of [
      await signToken(),
      await signEdDsa(current.privatePem),
    ]) {
      await expect(
        verifyCodesearchJwt({
          env: both,
          authorizationHeader: `Bearer ${token}`,
        }),
      ).resolves.not.toBeNull()
    }
  })

  it("rejects an EdDSA token when codesearch has only AUTH_SECRET", async () => {
    await expect(
      verifyCodesearchJwt({
        env,
        authorizationHeader: `Bearer ${await signEdDsa(current.privatePem)}`,
      }),
    ).rejects.toThrow()
  })
})
