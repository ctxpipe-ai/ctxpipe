import { HTTPException } from "hono/http-exception"
import {
  calculateJwkThumbprint,
  decodeProtectedHeader,
  exportJWK,
  importSPKI,
  jwtVerify,
} from "jose"
import { z } from "zod"

import { repositoryRevisionCheckoutKey } from "../../../../shared/workspace-checkout.js"
import { type Env, publicKeyPems } from "../config/env.js"
import { DEFAULT_CHECKOUT_KEY } from "../domain/repositories/paths.js"

export type VerifiedToken = {
  sub: string
  orgId: string
  principal: "user" | "service"
  repositoryRevisions?: Array<{ repositoryId: string; sha: string }>
  workspaceId?: string
  /**
   * The repositories that the Workspace links, as the backend minted them.
   * A Workspace token reads only these repositories, each at its published
   * checkout.
   */
  workspaceRepositoryIds?: string[]
}

/**
 * The checkout that a read of `repositoryId` uses:
 * - an ingestion run token (`repositoryRevisions`) reads its own `rev:<sha>`,
 * - a Workspace token reads the published checkout of a repository that the
 *   Workspace links, and gets 403 for any other repository,
 * - a token with no scope reads the published checkout.
 * A Workspace token needs `publishedCheckoutKey` from the repository row; a
 * call without it (an index write) gets 403, so a Workspace token never
 * writes the published checkout.
 */
export function checkoutKeyFromAuth(
  auth: Pick<
    VerifiedToken,
    "workspaceId" | "workspaceRepositoryIds" | "repositoryRevisions"
  >,
  repositoryId?: string,
  publishedCheckoutKey?: string,
): string {
  if (auth.repositoryRevisions) {
    const revisions = auth.repositoryRevisions.filter(
      (item) => item.repositoryId === repositoryId,
    )
    if (revisions.length !== 1 || !revisions[0])
      throw new HTTPException(403, {
        message: "Repository revision is not authorized",
      })
    return repositoryRevisionCheckoutKey(revisions[0].sha)
  }
  if (!auth.workspaceId) return publishedCheckoutKey ?? DEFAULT_CHECKOUT_KEY
  if (
    !workspaceLinksRepository(auth, repositoryId) ||
    publishedCheckoutKey === undefined
  )
    throw new HTTPException(403, {
      message: "Repository is not linked to this Workspace",
    })
  return publishedCheckoutKey
}

/** True when the Workspace token lists `repositoryId` exactly once. */
export function workspaceLinksRepository(
  auth: Pick<VerifiedToken, "workspaceRepositoryIds">,
  repositoryId: string | undefined,
): boolean {
  return (
    auth.workspaceRepositoryIds?.filter((id) => id === repositoryId).length ===
    1
  )
}

function readBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null
  const [scheme, token] = authHeader.split(" ")
  if (scheme !== "Bearer" || !token) return null
  return token
}

/** The public keys of `CODESEARCH_TOKEN_PUBLIC_KEYS`, by `kid`. */
const publicKeySets = new Map<string, Promise<Map<string, CryptoKey>>>()

function publicKeysByKid(value: string): Promise<Map<string, CryptoKey>> {
  let keys = publicKeySets.get(value)
  if (!keys) {
    keys = Promise.all(
      publicKeyPems(value).map(async (pem) => {
        const key = await importSPKI(pem, "EdDSA", { extractable: true })
        return [
          await calculateJwkThumbprint(await exportJWK(key)),
          key,
        ] as const
      }),
    ).then((entries) => new Map(entries))
    publicKeySets.set(value, keys)
  }
  return keys
}

/**
 * The key and the one algorithm that verify `token`. An EdDSA token needs a
 * `kid` of a configured public key. An HS256 token needs AUTH_SECRET, which
 * only release 1 of the move to public keys gives codesearch.
 */
async function verificationKey(
  env: Env,
  token: string,
): Promise<{ key: CryptoKey | Uint8Array; algorithm: string }> {
  const { alg, kid } = decodeProtectedHeader(token)
  if (alg === "EdDSA" && kid && env.CODESEARCH_TOKEN_PUBLIC_KEYS) {
    const key = (await publicKeysByKid(env.CODESEARCH_TOKEN_PUBLIC_KEYS)).get(
      kid,
    )
    if (key) return { key, algorithm: alg }
  }
  if (alg === "HS256" && env.AUTH_SECRET)
    return { key: new TextEncoder().encode(env.AUTH_SECRET), algorithm: alg }
  throw new Error("No configured key verifies the token")
}

export async function verifyCodesearchJwt(input: {
  env: Env
  authorizationHeader: string | undefined
}): Promise<VerifiedToken | null> {
  const token = readBearerToken(input.authorizationHeader)
  if (!token) return null

  const { key, algorithm } = await verificationKey(input.env, token)
  const { payload } = await jwtVerify(token, key, {
    algorithms: [algorithm],
    issuer: input.env.AUTH_ISSUER,
    audience: input.env.AUTH_TOKEN_AUDIENCE_CODESEARCH ?? "codesearch",
  })

  const subject = payload.sub
  const orgId = payload.orgId
  const principal = payload.principal
  if (
    typeof subject !== "string" ||
    typeof orgId !== "string" ||
    (principal !== "user" && principal !== "service")
  ) {
    return null
  }

  const scope = z
    .object({
      repositoryRevisions: z
        .array(
          z.object({
            repositoryId: z.string().min(1),
            sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
          }),
        )
        .min(1)
        .optional(),
      workspaceId: z
        .string()
        .regex(/^[a-zA-Z0-9_-]+$/)
        .optional(),
      workspaceRepositoryIds: z.array(z.string().min(1)).min(1).optional(),
      // The old Workspace claim. A token that carries it gets 401. Since
      // zod 4.6, an object refuses a missing key unless the key is optional.
      workspaceRevisions: z.undefined().optional(),
    })
    .safeParse(payload)
  if (!scope.success) return null
  const { workspaceId, workspaceRepositoryIds } = scope.data
  if (
    (scope.data.repositoryRevisions &&
      Boolean(workspaceId || workspaceRepositoryIds)) ||
    Boolean(workspaceId) !== Boolean(workspaceRepositoryIds)
  )
    return null

  return {
    sub: subject,
    ...(scope.data.repositoryRevisions
      ? { repositoryRevisions: scope.data.repositoryRevisions }
      : {}),
    orgId,
    principal,
    ...(workspaceId ? { workspaceId } : {}),
    ...(workspaceRepositoryIds ? { workspaceRepositoryIds } : {}),
  }
}

/**
 * The operations that change the data of one repository, as the subject of
 * the service token of the backend: `<operation>:<repositoryId>`.
 * - `repo-index`: the index phases (the token of an ingestion run carries
 *   its revision too),
 * - `repo-purge`: the purge of a deleted repository,
 * - `repo-gc`: the removal of old checkouts.
 */
type RepositoryOperation = "repo-index" | "repo-purge" | "repo-gc"

/**
 * True for a token of an operation that changes the data of `repositoryId`:
 * a service token whose subject names the operation and the repository, with
 * no Workspace scope. Only an index token can carry the revisions of an
 * ingestion run. Each other token is false, also a token that can read the
 * repository. The caller still checks the organization of the repository.
 */
export function isRepositoryOperationToken(
  auth: VerifiedToken,
  operation: RepositoryOperation,
  repositoryId: string,
): boolean {
  const scoped =
    auth.workspaceId !== undefined ||
    auth.workspaceRepositoryIds !== undefined ||
    (operation !== "repo-index" && auth.repositoryRevisions !== undefined)
  return (
    auth.principal === "service" &&
    auth.sub === `${operation}:${repositoryId}` &&
    !scoped
  )
}

/**
 * Admits a token to an operation that changes the data of `repositoryId`
 * (`isRepositoryOperationToken`) before any filesystem or database change.
 * Each other token gets 403.
 */
export function requireRepositoryOperation(
  auth: VerifiedToken,
  operation: RepositoryOperation,
  repositoryId: string,
): void {
  if (!isRepositoryOperationToken(auth, operation, repositoryId))
    throw new HTTPException(403, { message: "Access denied" })
}

/**
 * The checkout of an index write, after `requireRepositoryOperation`: the
 * `rev:<sha>` of an ingestion run token, whose revision must be the target,
 * or the published checkout.
 */
export function indexCheckoutFromAuth(
  auth: VerifiedToken,
  repositoryId: string,
  targetHash: string | undefined,
): string {
  const checkoutKey = checkoutKeyFromAuth(auth, repositoryId)
  const revision = auth.repositoryRevisions?.find(
    (item) => item.repositoryId === repositoryId,
  )
  if (revision && targetHash !== revision.sha)
    throw new HTTPException(403, {
      message: "Target commit does not match authenticated revision",
    })
  return checkoutKey
}
