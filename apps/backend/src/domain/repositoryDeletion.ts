import { and, eq } from "drizzle-orm"

import { signUpstreamJwt } from "../auth/upstreamJwt.js"
import { parseEnv } from "../config/env.js"
import {
  assertNotInOrgDbContext,
  getOrgDb,
  withOrgDbContext,
} from "../db/client.js"
import { organizations } from "../db/schema/auth.js"
import { claims } from "../db/schema/claims.js"
import { conversations } from "../db/schema/conversations.js"
import { objects } from "../db/schema/objects.js"
import { repositories } from "../db/schema/repositories.js"
import { repositoryCheckouts } from "../db/schema/repository_checkouts.js"
import { codesearchBaseUrl } from "../lib/agentToolRuntime.js"
import {
  TransientHttpError,
  withTransientHttpRetry,
} from "../lib/withTransientHttpRetry.js"
import { clearLinearSyncBindingsForRepository } from "../models/linear-connector.js"
import { clearNotionSyncBindingsForRepository } from "../models/notion-connector.js"
import { clearPagerdutySyncBindingsForRepository } from "../models/pagerduty-connector.js"
import { DEFAULT_CHECKOUT_KEY } from "../models/repositories.js"
import { clearSlackSyncBindingsForRepository } from "../models/slack-connector.js"
import { log } from "../observability/logger.js"
import {
  purgeRepositoryEvidencePg,
  type RetractionStats,
} from "../retrieval/services/ingestionRetraction.js"

async function mintCodesearchPurgeJwt(
  orgId: string,
  repositoryId: string,
): Promise<string> {
  const env = parseEnv(process.env as Record<string, string | undefined>)
  return signUpstreamJwt({
    env,
    audience: env.AUTH_TOKEN_AUDIENCE_CODESEARCH ?? "codesearch",
    claims: {
      sub: `repo-purge:${repositoryId}`,
      orgId,
      principal: "service",
    },
  })
}

function logDeletionPhase(
  step: string,
  startedAt: number,
  fields: Record<string, unknown>,
): void {
  log.info({
    step,
    message: "repositoryDeletion: phase complete",
    durationMs: Date.now() - startedAt,
    ...fields,
  })
}

/**
 * Removes the codesearch data of a repository: its clones, caches and Zoekt
 * shards. Codesearch purges only a repository whose row it can read in the
 * organization of the token, so the row must exist. A failure throws: the
 * caller keeps the row, and a retry purges again.
 */
async function purgeCodesearchRepository(params: {
  orgId: string
  repositoryId: string
  zoektRepoId: number
}): Promise<void> {
  assertNotInOrgDbContext()
  const url = `${codesearchBaseUrl()}/${params.repositoryId}/purge`
  const codesearchStarted = Date.now()
  const res = await withTransientHttpRetry(
    async () => {
      const token = await mintCodesearchPurgeJwt(
        params.orgId,
        params.repositoryId,
      )
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ zoektRepoId: params.zoektRepoId }),
      })
      if ([502, 503, 504].includes(response.status)) {
        await response.text().catch(() => "")
        throw new TransientHttpError(
          `codesearch purge transient ${response.status}`,
          response.status,
        )
      }
      return response
    },
    { retries: 10, baseDelayMs: 200, maxDelayMs: 30_000 },
  )
  if (!res.ok) {
    const text = await res.text().catch(() => "")
    throw new Error(
      `codesearch purge failed (${res.status}): ${text.slice(0, 500)}`,
    )
  }
  logDeletionPhase("repositoryDeletion.codesearch", codesearchStarted, {
    repositoryId: params.repositoryId,
    zoektRepoId: params.zoektRepoId,
  })
}

/**
 * Marks the repository `unindexing` and reads the Zoekt id of its published
 * checkout. In that state the backend starts no index run and codesearch
 * refuses each index phase, so no index writes after the purge. Must run
 * inside {@link withOrgDbContext}.
 */
async function markRepositoryForDeletion(params: {
  orgId: string
  repositoryId: string
}): Promise<{ found: boolean; zoektRepoId: number | null }> {
  const db = getOrgDb()
  const where = and(
    eq(repositories.id, params.repositoryId),
    eq(repositories.orgId, params.orgId),
  )
  const marked = await db
    .update(repositories)
    .set({
      indexReady: false,
      indexingStatus: "unindexing",
      indexingReason: null,
      indexingStep: null,
      indexingStepTotal: null,
      indexingStepKey: null,
      updatedAt: new Date(),
    })
    .where(where)
  if (!marked.rowCount) return { found: false, zoektRepoId: null }
  const [checkout] = await db
    .select({ zoektRepoId: repositoryCheckouts.zoektRepoId })
    .from(repositoryCheckouts)
    .where(
      and(
        eq(repositoryCheckouts.repositoryId, params.repositoryId),
        eq(repositoryCheckouts.orgId, params.orgId),
        eq(repositoryCheckouts.checkoutKey, DEFAULT_CHECKOUT_KEY),
      ),
    )
    .limit(1)
  return { found: true, zoektRepoId: checkout?.zoektRepoId ?? null }
}

/** Runs one named step of a delete: a durable workflow step, or at once. */
type DeletionStep = <T>(name: string, run: () => Promise<T>) => Promise<T>

/**
 * Deletes a repository row and its codesearch data, in the one order of each
 * delete path: mark the repository `unindexing`, purge codesearch while the
 * row exists, then delete the row. Codesearch purges only a repository row
 * of the organization of the token. A failed purge throws and keeps the row,
 * so a retry runs the same order. Call it outside an org SQL transaction.
 */
export async function deleteRepositoryWithCodesearchData(
  params: { orgId: string; repositoryId: string },
  step: DeletionStep = (_name, run) => run(),
): Promise<{ found: boolean; deleted: boolean }> {
  assertNotInOrgDbContext()
  // A new step name: a durable record of an older step under the old name
  // ("mark-unindexing") never replays into this one.
  const marked = await step("mark-for-deletion", () =>
    withOrgDbContext(params.orgId, () => markRepositoryForDeletion(params)),
  )
  if (!marked.found) return { found: false, deleted: false }
  const { zoektRepoId } = marked
  if (zoektRepoId != null && zoektRepoId > 0)
    await step("purge-codesearch", () =>
      purgeCodesearchRepository({ ...params, zoektRepoId }),
    )
  const deleted = await step("delete-row", () =>
    withOrgDbContext(params.orgId, () => deleteRepositoryRowPostgres(params)),
  )
  return { found: true, deleted }
}

type RepositoryDeletionPrepareResult = {
  found: boolean
  stats: RetractionStats
}

function emptyStats(): RetractionStats {
  return {
    renamedEvidenceRows: 0,
    deletedEvidenceRows: 0,
    claimsUpdated: 0,
    claimsDeleted: 0,
    orphanObjectsDeleted: 0,
  }
}

/**
 * Lookup + evidence reconciliation only (no repository row delete).
 * Must run inside {@link withOrgDbContext}. Kept separate from row delete so
 * OpenWorkflow can persist the lookup before the row is removed.
 */
export async function prepareRepositoryDeletionPostgres(params: {
  orgId: string
  repositoryId: string
}): Promise<RepositoryDeletionPrepareResult> {
  const db = getOrgDb()
  const lookupStarted = Date.now()
  const [row] = await db
    .select({ id: repositories.id })
    .from(repositories)
    .where(
      and(
        eq(repositories.id, params.repositoryId),
        eq(repositories.orgId, params.orgId),
      ),
    )
    .limit(1)

  if (!row) {
    log.info({
      step: "repositoryDeletion.lookup",
      message: "repositoryDeletion: repository not found",
      repositoryId: params.repositoryId,
      durationMs: Date.now() - lookupStarted,
    })
    return { found: false, stats: emptyStats() }
  }

  logDeletionPhase("repositoryDeletion.lookup", lookupStarted, {
    repositoryId: params.repositoryId,
  })

  const evidenceStarted = Date.now()
  const stats = await purgeRepositoryEvidencePg(db, {
    orgId: params.orgId,
    repositoryId: params.repositoryId,
  })

  logDeletionPhase("repositoryDeletion.evidence_purge", evidenceStarted, {
    repositoryId: params.repositoryId,
    ...stats,
  })

  return { found: true, stats }
}

/**
 * Deletes the repository row (cascades checkouts). Idempotent when already gone.
 * Must run inside {@link withOrgDbContext}.
 */
async function deleteRepositoryRowPostgres(params: {
  orgId: string
  repositoryId: string
}): Promise<boolean> {
  const db = getOrgDb()
  const started = Date.now()
  // Connector sync bindings live in connections.config (no FK). Clear them first so
  // webhooks/UI cannot keep targeting a deleted repository.
  const linearCleared = await clearLinearSyncBindingsForRepository(params)
  const notionCleared = await clearNotionSyncBindingsForRepository(params)
  const slackCleared = await clearSlackSyncBindingsForRepository(params)
  const pagerdutyCleared = await clearPagerdutySyncBindingsForRepository(params)
  const del = await db
    .delete(repositories)
    .where(
      and(
        eq(repositories.id, params.repositoryId),
        eq(repositories.orgId, params.orgId),
      ),
    )
  const deleted = Boolean(del.rowCount && del.rowCount > 0)
  logDeletionPhase("repositoryDeletion.delete_row", started, {
    repositoryId: params.repositoryId,
    deleted,
    linearCleared,
    notionCleared,
    slackCleared,
    pagerdutyCleared,
  })
  return deleted
}

/**
 * Wipes all org-scoped product data before Better Auth removes the organization
 * row.
 *
 * Call it outside an org SQL transaction: it opens its own
 * ({@link withOrgDbContext}, with {@link getOrgDb} for all queries and
 * deletes), and then queues a workflow and calls codesearch. Each repository
 * goes through {@link deleteRepositoryWithCodesearchData}. The worker deletes
 * the ClickHouse rows of the knowledge plane (`knowledge-purge`): this
 * function queues that purge after the Postgres deletes.
 */
export async function purgeOrgDataBeforeAuthDelete(
  orgId: string,
): Promise<void> {
  const repoIds = await withOrgDbContext(orgId, async () => {
    const db = getOrgDb()
    const [orgRow] = await db
      .select({ slug: organizations.slug })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1)
    if (!orgRow) return null
    const rows = await db
      .select({ id: repositories.id })
      .from(repositories)
      .where(eq(repositories.orgId, orgId))
    return rows.map((row) => row.id)
  })

  if (!repoIds) {
    log.error({
      step: "purgeOrgDataBeforeAuthDelete",
      message: "purgeOrgDataBeforeAuthDelete: organization not found",
      orgId,
    })
    return
  }

  // Each repository in the order of each delete path: codesearch purges a
  // repository only while its row exists. A failed purge fails the hook, so
  // the organization row stays, and a retry of the delete goes on.
  for (const repositoryId of repoIds)
    await deleteRepositoryWithCodesearchData({ orgId, repositoryId })

  await withOrgDbContext(orgId, async () => {
    const db = getOrgDb()
    await db.delete(claims).where(eq(claims.orgId, orgId))
    await db.delete(objects).where(eq(objects.orgId, orgId))
    await db.delete(conversations).where(eq(conversations.orgId, orgId))
  })

  // A failed enqueue fails the hook, so the organization row stays, and a
  // retry of the delete queues the purge again. A dynamic import: the
  // OpenWorkflow client connects when it loads, and it needs DATABASE_URL.
  const { enqueueKnowledgePurge } =
    await import("../openworkflow/enqueue-knowledge-purge.js")
  await enqueueKnowledgePurge({ orgId, workspaceId: null })
}
