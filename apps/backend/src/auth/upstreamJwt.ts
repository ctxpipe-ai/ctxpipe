import {
  calculateJwkThumbprint,
  exportJWK,
  importPKCS8,
  type JWTHeaderParameters,
  SignJWT,
} from "jose"

import type { Env } from "../config/env.js"

type UpstreamPrincipal = "user" | "service"

type UpstreamClaims = {
  sub: string
  orgId: string
  principal: UpstreamPrincipal
  repositoryRevisions?: Array<{ repositoryId: string; sha: string }>
  workspaceId?: string
  /** The repositories that a Workspace token may read. */
  workspaceRepositoryIds?: string[]
}

const signingKeys = new Map<
  string,
  Promise<{ key: CryptoKey; header: JWTHeaderParameters }>
>()

/**
 * The key and the header of a codesearch token: EdDSA with the private key
 * and its RFC 7638 thumbprint as `kid`, or HS256 with AUTH_SECRET while the
 * deploy has no private key (release 1 of the move to public keys).
 */
async function signingKey(
  env: Env,
): Promise<{ key: CryptoKey | Uint8Array; header: JWTHeaderParameters }> {
  const pem = env.CODESEARCH_TOKEN_PRIVATE_KEY
  if (!pem)
    return {
      key: new TextEncoder().encode(env.AUTH_SECRET),
      header: { alg: "HS256" },
    }
  let signing = signingKeys.get(pem)
  if (!signing) {
    signing = importPKCS8(pem, "EdDSA", { extractable: true }).then(
      async (key) => ({
        key,
        header: {
          alg: "EdDSA",
          kid: await calculateJwkThumbprint(await exportJWK(key)),
        },
      }),
    )
    signingKeys.set(pem, signing)
  }
  return signing
}

export async function signUpstreamJwt(input: {
  env: Env
  audience: string
  claims: UpstreamClaims
}): Promise<string> {
  const { key, header } = await signingKey(input.env)
  const issuer =
    input.env.AUTH_ISSUER ?? input.env.AUTH_BASE_URL ?? "ctxpipe-backend"
  return new SignJWT({
    orgId: input.claims.orgId,
    principal: input.claims.principal,
    ...(input.claims.repositoryRevisions
      ? { repositoryRevisions: input.claims.repositoryRevisions }
      : {}),
    ...(input.claims.workspaceRepositoryIds
      ? { workspaceRepositoryIds: input.claims.workspaceRepositoryIds }
      : {}),
    ...(input.claims.workspaceId
      ? { workspaceId: input.claims.workspaceId }
      : {}),
  })
    .setProtectedHeader(header)
    .setSubject(input.claims.sub)
    .setIssuer(issuer)
    .setAudience(input.audience)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(key)
}
