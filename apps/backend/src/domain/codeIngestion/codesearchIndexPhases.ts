import { z } from "zod"

import type { CheckedPlainGitRemote } from "../../../../../shared/plain-git.js"
import { signUpstreamJwt } from "../../auth/upstreamJwt.js"
import { parseEnv } from "../../config/env.js"
import { codesearchBaseUrl } from "../../lib/agentToolRuntime.js"
import { readCodesearchError } from "../../lib/codesearchError.js"
import {
  CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY,
  isCodesearchTaskDeath,
  isHeadersTimeout,
  isMemoryFitFailure,
  userFacingIndexingError,
} from "../../lib/memoryFitError.js"
import { withTransientHttpRetry } from "../../lib/withTransientHttpRetry.js"
import { log } from "../../observability/logger.js"
import { RepositoryGoneError } from "./repositoryGone.js"

const renameSchema = z.object({
  from: z.string(),
  to: z.string(),
})

const cloneCheckoutResultSchema = z.object({
  targetHash: z.string(),
  ingestMode: z.enum(["full", "partial"]),
  changedPaths: z.array(z.string()),
  deletedPaths: z.array(z.string()),
  renames: z.array(renameSchema),
})

const cloneCheckoutResponseSchema = cloneCheckoutResultSchema.extend({
  ok: z.literal(true),
})

const detectLanguagesResponseSchema = z.object({
  ok: z.literal(true),
  detectedLanguages: z.array(z.string()),
  languagesToIndex: z.array(z.string()),
})

const okResponseSchema = z.object({ ok: z.literal(true) })
const scipLangResponseSchema = z.object({
  ok: z.literal(true),
  issue: z.string().optional(),
})
const mergeScipResponseSchema = z.object({
  ok: z.literal(true),
  shardCount: z.number().int().nonnegative(),
})

export class CodesearchAdmissionBusyError extends Error {
  override readonly name = "CodesearchAdmissionBusyError"
}

export function isCodesearchAdmissionBusyError(
  error: unknown,
): error is CodesearchAdmissionBusyError {
  return error instanceof CodesearchAdmissionBusyError
}

type CodesearchIndexAuth = {
  repositoryId: string
  orgId: string
  repositoryRevisions?: Array<{ repositoryId: string; sha: string }>
}

async function authorizedCodesearchFetch(
  path: string,
  auth: CodesearchIndexAuth,
  init: RequestInit,
): Promise<Response> {
  const env = parseEnv(process.env as Record<string, string | undefined>)
  const token = await signUpstreamJwt({
    env,
    audience: env.AUTH_TOKEN_AUDIENCE_CODESEARCH ?? "codesearch",
    claims: {
      sub: `repo-index:${auth.repositoryId}`,
      orgId: auth.orgId,
      principal: "service",
      ...(auth.repositoryRevisions
        ? { repositoryRevisions: auth.repositoryRevisions }
        : {}),
    },
  })
  return fetch(`${codesearchBaseUrl()}/${auth.repositoryId}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(init.headers ?? {}),
    },
  })
}

async function codesearchPhaseFetch(
  path: string,
  auth: CodesearchIndexAuth,
  init: RequestInit,
): Promise<Response> {
  try {
    return await withTransientHttpRetry(
      () => authorizedCodesearchFetch(path, auth, init),
      { retries: 10, baseDelayMs: 200, maxDelayMs: 30_000 },
    )
  } catch (error) {
    if (isMemoryFitFailure(error) || isCodesearchTaskDeath(error)) {
      log.info({
        step: "repository-index.memory_exceeded",
        path,
        repositoryId: auth.repositoryId,
        error: userFacingIndexingError(error),
      })
      throw new Error(CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY, { cause: error })
    }
    throw error
  }
}

async function parseOrThrow<T>(
  res: Response,
  schema: z.ZodType<T>,
  label: string,
): Promise<T> {
  if (!res.ok) {
    const failure = await readCodesearchError(res)
    if (failure.code === "repository_not_found") {
      throw new RepositoryGoneError(failure.message || undefined)
    }
    const combined = `${label} failed with status ${failure.status}: ${failure.message}`
    if (failure.status === 429) {
      throw new CodesearchAdmissionBusyError(combined)
    }
    throw new Error(
      isMemoryFitFailure(combined) || isMemoryFitFailure(failure.message)
        ? CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY
        : combined,
    )
  }
  const bodyText = await res.text()
  let json: unknown
  try {
    json = JSON.parse(bodyText) as unknown
  } catch {
    throw new Error(`${label} returned non-JSON body`)
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success) {
    throw new Error(`${label} returned unexpected JSON body`)
  }
  return parsed.data
}

export async function codesearchIndexCloneCheckout(
  auth: CodesearchIndexAuth,
  body: {
    githubToken?: string
    /** The checked plain git remote of a repository with no token (CTX-815). */
    plainGit?: CheckedPlainGitRemote
    targetHash?: string
    fromHash?: string
    checkoutKey?: string
  },
): Promise<{
  targetHash: string
  ingestMode: "full" | "partial"
  changedPaths: string[]
  deletedPaths: string[]
  renames: Array<{ from: string; to: string }>
}> {
  // The first clone of a large repository takes minutes, and codesearch
  // (Bun) closes a request that gets no answer in 10 s. So this client asks
  // for 202 and reads the clone back, as for Zoekt (CTX-1985). An older
  // codesearch answers 200 when the clone is done.
  const res = await codesearchPhaseFetch("/index/clone-checkout", auth, {
    method: "POST",
    headers: { Prefer: "respond-async" },
    body: JSON.stringify(body),
  })
  if (res.status === 202) {
    await res.body?.cancel()
    const query = new URLSearchParams()
    if (body.targetHash) query.set("targetHash", body.targetHash)
    if (body.fromHash) query.set("fromHash", body.fromHash)
    const { checkout } = await waitForPhase(
      auth,
      `/index/clone-checkout?${query}`,
      "clone-checkout",
      z.object({ checkout: cloneCheckoutResultSchema }),
    )
    return checkout
  }
  const data = await parseOrThrow(
    res,
    cloneCheckoutResponseSchema,
    "codesearch index clone-checkout",
  )
  return {
    targetHash: data.targetHash,
    ingestMode: data.ingestMode,
    changedPaths: data.changedPaths,
    deletedPaths: data.deletedPaths,
    renames: data.renames,
  }
}

/**
 * Build the Zoekt index. This client asks for 202 (`Prefer: respond-async`,
 * RFC 7240): codesearch then answers 202 and continues the phase, and this
 * client reads it back (an index run in a sandbox holds the time of each
 * SCIP indexer too). An older codesearch answers 200 when the phase is done.
 */
export async function codesearchIndexZoekt(
  auth: CodesearchIndexAuth,
): Promise<void> {
  const res = await codesearchPhaseFetch("/index/zoekt", auth, {
    method: "POST",
    headers: { Prefer: "respond-async" },
    body: JSON.stringify({}),
  })
  if (res.status === 202) {
    await res.body?.cancel()
    await waitForPhase(auth, "/index/zoekt", "zoekt", z.object({}))
    return
  }
  await parseOrThrow(res, okResponseSchema, "codesearch index zoekt")
}

export async function codesearchIndexDetectLanguages(
  auth: CodesearchIndexAuth,
  body: {
    ingestMode: "full" | "partial"
    changedPaths: string[]
    deletedPaths: string[]
    renames: Array<{ from: string; to: string }>
  },
): Promise<{ detectedLanguages: string[]; languagesToIndex: string[] }> {
  const res = await codesearchPhaseFetch("/index/detect-languages", auth, {
    method: "POST",
    body: JSON.stringify(body),
  })
  const data = await parseOrThrow(
    res,
    detectLanguagesResponseSchema,
    "codesearch index detect-languages",
  )
  return {
    detectedLanguages: data.detectedLanguages,
    languagesToIndex: data.languagesToIndex,
  }
}

const runStatusSchema = z.object({
  status: z.enum(["running", "succeeded", "failed"]),
  error: z.string().optional(),
})

/**
 * Reads a codesearch run that answered 202 back each second until it
 * settles, and gives the fields of its result (`result`). `label` names the
 * call in each error: "codesearch index zoekt".
 */
export async function readBackCodesearchRun<T>(
  read: () => Promise<Response>,
  label: string,
  result: z.ZodType<T>,
): Promise<T> {
  for (;;) {
    try {
      const res = await read()
      if (res.status === 404) {
        throw new Error(`${label} status was lost`)
      }
      if (!res.ok) {
        const failure = await readCodesearchError(res)
        throw new Error(
          `${label} status failed with status ${failure.status}: ${failure.message}`,
        )
      }
      const json: unknown = await res.json()
      const run = runStatusSchema.safeParse(json)
      if (!run.success) {
        throw new Error(`${label} returned an unexpected status`)
      }
      if (run.data.status === "running") {
        await new Promise((resolve) => setTimeout(resolve, 1_000))
        continue
      }
      if (run.data.status === "succeeded") {
        const parsed = result.safeParse(json)
        if (!parsed.success)
          throw new Error(`${label} returned an unexpected result`)
        return parsed.data
      }
      const error = new Error(run.data.error ?? `${label} failed`)
      if (isMemoryFitFailure(error)) {
        throw new Error(CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY, { cause: error })
      }
      throw error
    } catch (error) {
      if (!isHeadersTimeout(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    }
  }
}

/** Reads an accepted index phase back until it settles. */
function waitForPhase<T>(
  auth: CodesearchIndexAuth,
  path: string,
  phase: string,
  result: z.ZodType<T>,
): Promise<T> {
  return readBackCodesearchRun(
    () => authorizedCodesearchFetch(path, auth, { method: "GET" }),
    `codesearch index ${phase}`,
    result,
  )
}

/**
 * Build one language's SCIP shard. `issue` is a public-facing note when the
 * shard was built but is incomplete (some TypeScript projects failed).
 */
export async function codesearchIndexScipLang(
  auth: CodesearchIndexAuth,
  language: string,
  detectedLanguages: string[],
): Promise<{ issue?: string }> {
  const res = await codesearchPhaseFetch(
    `/index/scip/${encodeURIComponent(language)}`,
    auth,
    {
      method: "POST",
      body: JSON.stringify({ detectedLanguages }),
    },
  )
  if (res.status === 202) {
    const { issue } = await waitForPhase(
      auth,
      `/index/scip/${encodeURIComponent(language)}`,
      `scip:${language}`,
      z.object({ issue: z.string().optional() }),
    )
    return issue ? { issue } : {}
  }
  const { issue } = await parseOrThrow(
    res,
    scipLangResponseSchema,
    `codesearch index scip:${language}`,
  )
  return issue ? { issue } : {}
}

export async function codesearchIndexMergeScip(
  auth: CodesearchIndexAuth,
  detectedLanguages: string[],
  languagesToMerge?: string[],
): Promise<{ shardCount: number }> {
  // The merge and the upload of a large index can pass the 10 s after which
  // codesearch (Bun) closes a request with no answer (CTX-2068). So this
  // client asks for 202 and reads the merge back. An older codesearch
  // answers 200 when the merge is done.
  const res = await codesearchPhaseFetch("/index/merge-scip", auth, {
    method: "POST",
    headers: { Prefer: "respond-async" },
    body: JSON.stringify({
      detectedLanguages,
      ...(languagesToMerge !== undefined ? { languagesToMerge } : {}),
    }),
  })
  if (res.status === 202) {
    await res.body?.cancel()
    const { shardCount } = await waitForPhase(
      auth,
      "/index/merge-scip",
      "merge-scip",
      z.object({ shardCount: z.number().int().nonnegative() }),
    )
    return { shardCount }
  }
  return parseOrThrow(
    res,
    mergeScipResponseSchema,
    "codesearch index merge-scip",
  )
}
