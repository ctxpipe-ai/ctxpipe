import type {
  SandboxHandle,
  SandboxProvider as TanstackSandboxProvider,
} from "@tanstack/ai-sandbox"
import { and, eq } from "drizzle-orm"

import { getSystemDb, withOrgDbContext } from "../../db/client.js"
import { organizations } from "../../db/schema/auth.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { listOrgConversationsForSandboxGc } from "../../models/conversations.js"
import {
  BASE_BUILD_LEASE_MS,
  countRunningSandboxes,
  deleteSandboxInstance,
  getSandboxInstance,
  isRunningSandboxProvider,
  keepsFilesWhenStopped,
  listSandboxInstances,
  ownershipOf,
  persistSandboxInstance,
  type RunningSandboxProvider,
  SandboxInstanceOwnershipConflict,
  unfinishedOrgWorkflowRunIds,
} from "../../models/workspaces.js"
import { log } from "../../observability/logger.js"
import { INGESTION_V2_WORKFLOW_NAME } from "../ingestion/ingestion-run.js"
import {
  AgentTaskLimitError,
  CHAT_SANDBOX_DELETE_AFTER_MS,
  CHAT_SANDBOX_IDLE_STOP_MS,
  CHAT_SANDBOX_RETENTION_MS,
  INGEST_SHARD_LIMIT_MS,
  ingestShardStartedAt,
  ORG_INGEST_SANDBOX_LIMIT,
  ORG_RUNNING_SANDBOX_LIMIT,
} from "./chat-lifecycle.js"
import { POOL_SESSION_TTL_MS, poolRowDueAt } from "./chat-sandbox-pool.js"
import { pushBeforeSandboxDelete } from "./conversation-branch-push.js"
import { closeIdleSessionVault } from "./docker-run-vault.js"
import type { WorkspaceRevision } from "./revision.js"
import {
  revokeFinishedIngestGitTokens,
  revokeIdleRunGitTokens,
  revokeRunGitTokens,
} from "./run-git-tokens.js"
import {
  postgresSandboxLocks,
  withSandboxLockIfFree,
} from "./sandbox-lock-store.js"
import { stopDetachedProviderSandbox } from "./sandbox-provider.js"
import {
  currentSandboxAgent,
  type SandboxAgent,
} from "./workspace-base-providers.js"
import {
  collectUnusedWorkspaceBases,
  destroyDeletedOrgSandboxes,
  destroyUnusedSandbox,
} from "./workspace-sandbox-cleanup.js"

/**
 * Retries (a turn holds the conversation, a stop or delete failed) land on
 * the next 5-minute boundary, so every run that retries within the same
 * window schedules the same next run. Five minutes also stays inside the
 * PR worker's 10-minute idle window.
 */
const RETRY_GRID_MS = 5 * 60_000

export class SandboxCapacityError extends Error {
  /** Carried into the chat stream's RUN_ERROR, so clients can tell it apart. */
  readonly code = "sandbox_capacity"
  /** `limit`: the organization uses its slots, or the deploy its agent tasks. */
  constructor(limit: "organization" | "deploy") {
    super(
      limit === "deploy"
        ? "All chat sandboxes are in use right now. Try again in a few minutes."
        : `Workspace chat is at capacity: your organization already has ${ORG_RUNNING_SANDBOX_LIMIT} chats running. Try again in a few minutes, after an idle chat stops.`,
    )
    this.name = "SandboxCapacityError"
  }
}

/**
 * Every start of a conversation sandbox (a create, or the resume of a stopped
 * one) takes one of the organization's running slots, counted from our
 * sandbox table under an org-wide lock. A create reserves its row before the
 * provider call, so concurrent starts in other Workspaces see it, and gives
 * the slot back at once if the create or its setup fails. At capacity the
 * start fails with `SandboxCapacityError`.
 */
export function withConversationSandboxSlots(
  provider: TanstackSandboxProvider,
  owner: {
    orgId: string
    workspaceId: string
    conversationId: string
    provider: RunningSandboxProvider
    image: string
    revision: WorkspaceRevision
  },
): TanstackSandboxProvider {
  return withSandboxSlots(
    provider,
    { ...owner, kind: "chat" },
    (limit) => new SandboxCapacityError(limit),
  )
}

/** No ingest slot of the org, or no agent task of the deploy, is free now. */
export class IngestSandboxSlotsFull extends Error {
  constructor() {
    super(
      `The organization already runs ${ORG_INGEST_SANDBOX_LIMIT} ingest sandboxes or ${ORG_RUNNING_SANDBOX_LIMIT} sandboxes in total, or the deploy runs all its agent tasks`,
    )
    this.name = "IngestSandboxSlotsFull"
  }
}

/**
 * The same slots for one ingest shard (ADR-052). An ingest start also counts
 * against the org's ingest limit (40 of the 50), so chat keeps 10 slots. At
 * capacity the start fails with `IngestSandboxSlotsFull` before it holds a
 * sandbox; the workflow waits and tries again (`runSandboxStep`).
 */
export function withIngestSandboxSlots(
  provider: TanstackSandboxProvider,
  owner: {
    orgId: string
    workspaceId: string
    /** The ingest thread, `ingest:<runId>:<shard>`. */
    threadId: string
    runId: string
    provider: RunningSandboxProvider
    image: string
  },
): TanstackSandboxProvider {
  return withSandboxSlots(
    provider,
    {
      kind: "ingest",
      orgId: owner.orgId,
      workspaceId: owner.workspaceId,
      conversationId: owner.threadId,
      runId: owner.runId,
      provider: owner.provider,
      image: owner.image,
      revision: null,
    },
    () => new IngestSandboxSlotsFull(),
    async (key) =>
      (await countRunningSandboxes(owner.orgId, key, "ingest")) <
      ORG_INGEST_SANDBOX_LIMIT,
  )
}

/**
 * At capacity a start fails with `full(limit)`: the capacity of the organization,
 * or the agent tasks of the deploy (nitro). `kindFree` adds a limit for the
 * sandbox's own kind.
 */
function withSandboxSlots(
  provider: TanstackSandboxProvider,
  owner: {
    kind: "chat" | "ingest"
    orgId: string
    workspaceId: string
    conversationId: string
    runId?: string
    provider: RunningSandboxProvider
    image: string
    revision: WorkspaceRevision | null
  },
  full: (limit: "organization" | "deploy") => Error,
  kindFree?: (key: string) => Promise<boolean>,
): TanstackSandboxProvider {
  const { orgId } = owner
  const underSlots = <T>(fn: () => Promise<T>) =>
    postgresSandboxLocks(orgId).withLock("org-sandbox-slots", fn)
  const assertSlotFree = async (key: string) => {
    if (
      (await countRunningSandboxes(orgId, key)) >= ORG_RUNNING_SANDBOX_LIMIT ||
      (kindFree && !(await kindFree(key)))
    )
      throw full("organization")
  }
  /** Drop a reservation whose create never finished; a finished one is kept. */
  const release = async (key: string) => {
    try {
      await deleteSandboxInstance(key, orgId, {
        kind: owner.kind,
        workspaceId: owner.workspaceId,
        conversationId: owner.conversationId,
        provider: owner.provider,
        providerSandboxId: null,
        image: owner.image,
        revision: owner.revision,
      })
    } catch (error) {
      if (!(error instanceof SandboxInstanceOwnershipConflict)) throw error
    }
  }
  return {
    name: provider.name,
    capabilities: () => provider.capabilities(),
    async create(input) {
      // Stock `ensure` always passes the sandbox key as the create id.
      const key = input.id
      if (!key) throw new Error("Sandbox create needs its key")
      await underSlots(async () => {
        // Row-level security hides another org's Workspace.
        const [workspace] = await withOrgDbContext(orgId, (db) =>
          db
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(
              and(
                eq(workspaces.id, owner.workspaceId),
                eq(workspaces.orgId, orgId),
              ),
            ),
        )
        if (!workspace)
          throw new Error(
            `Workspace ${owner.workspaceId} does not belong to the sandbox's organization`,
          )
        const existing = await getSandboxInstance(key, orgId)
        await assertSlotFree(key)
        await persistSandboxInstance(
          {
            id: key,
            kind: owner.kind,
            orgId,
            workspaceId: owner.workspaceId,
            conversationId: owner.conversationId,
            provider: owner.provider,
            providerSandboxId: null,
            image: owner.image,
            revision: owner.revision,
            latestRunId: owner.runId ?? null,
            state: "live",
            lastHeartbeatAt: new Date(),
          },
          existing ? ownershipOf(existing) : undefined,
        )
      })
      let created: SandboxHandle
      try {
        created = await provider.create(input)
      } catch (error) {
        await release(key)
        throw error instanceof AgentTaskLimitError ? full("deploy") : error
      }
      // Stock ensure destroys the handle when setup fails or is aborted.
      const { snapshot, fork } = created
      return {
        ...created,
        // Docker keeps these on its prototype; spread drops them.
        ...(snapshot
          ? { snapshot: (label?: string) => snapshot.call(created, label) }
          : {}),
        ...(fork ? { fork: () => fork.call(created) } : {}),
        destroy: async () => {
          await created.destroy()
          await release(key)
        },
      }
    },
    async resume(input) {
      const listed = (
        await withOrgDbContext(orgId, () =>
          listSandboxInstances({
            conversationId: owner.conversationId,
            kind: owner.kind,
          }),
        )
      ).find((row) => row.providerSandboxId === input.id)
      if (listed?.state !== "stopped") return provider.resume(input)
      const claimed = await underSlots(async () => {
        const row = await getSandboxInstance(listed.id, orgId)
        // Deleted since it was listed: start a fresh sandbox instead.
        if (!row || row.providerSandboxId !== input.id) return false
        if (row.state !== "stopped") return true
        await assertSlotFree(row.id)
        await persistSandboxInstance(
          { ...row, state: "live", lastHeartbeatAt: new Date() },
          ownershipOf(row),
        )
        return true
      })
      return claimed ? provider.resume(input) : null
    },
    destroy: (input) => provider.destroy(input),
    ...(provider.restoreSnapshot
      ? { restoreSnapshot: provider.restoreSnapshot.bind(provider) }
      : {}),
  }
}

/**
 * Stop one live sandbox and keep its files; `idleSince` leaves it running if
 * it was used after that. A reservation whose create never finished has no
 * provider sandbox, so its row is removed instead. The caller holds the
 * conversation's lock, which turns and Files writes also hold, so no turn or
 * write uses the sandbox. A Files read does not wait for the lock: it reads
 * only from a live row's sandbox that runs, and never starts or resumes one.
 * A stop can make that read fail; the pane reads again.
 */
async function stopSandboxRow(
  orgId: string,
  id: string,
  idleSince?: Date,
): Promise<boolean> {
  return postgresSandboxLocks(orgId).withLock(`sandbox:${id}`, async () => {
    const row = await getSandboxInstance(id, orgId)
    if (
      !row ||
      row.state !== "live" ||
      !isRunningSandboxProvider(row.provider) ||
      // The idle sweep pushes and deletes it (see `sweepConversationSandboxes`).
      !keepsFilesWhenStopped(row.provider)
    )
      return false
    if (idleSince && row.lastHeartbeatAt > idleSince) return false
    if (!row.providerSandboxId) {
      await deleteSandboxInstance(id, orgId, ownershipOf(row))
      return true
    }
    await stopDetachedProviderSandbox({
      providerSandboxId: row.providerSandboxId,
    })
    await persistSandboxInstance({ ...row, state: "stopped" }, ownershipOf(row))
    return true
  })
}

/**
 * Stop a conversation's running sandboxes now, when a run nobody watches
 * (MCP, API callers) ends, so it never holds a slot while idle. If another
 * turn holds the conversation, its end schedules the idle sweep instead. A
 * failure is logged; the sweep that run's turn end scheduled stops it.
 */
export async function stopConversationSandboxes(input: {
  orgId: string
  conversationId: string
}): Promise<void> {
  try {
    await withSandboxLockIfFree(
      input.orgId,
      `chat-thread:${input.conversationId}`,
      async () => {
        const rows = await withOrgDbContext(input.orgId, () =>
          listSandboxInstances({
            conversationId: input.conversationId,
            kind: "chat",
            state: "live",
          }),
        )
        for (const row of rows.filter((item) =>
          isRunningSandboxProvider(item.provider),
        ))
          await stopSandboxRow(input.orgId, row.id)
      },
    )
  } catch (error) {
    log.error({
      step: "conversation-sandbox-stop",
      message: `Stopping the sandbox after an unattended run failed: ${String(error)}`,
      conversationId: input.conversationId,
    })
  }
}

/** Pass a run's chunks through, then stop its sandboxes however it ends. */
export async function* stoppingSandboxWhenDone<T>(
  target: { orgId: string; conversationId: string },
  stream: AsyncIterable<T>,
): AsyncGenerator<T> {
  try {
    yield* stream
  } finally {
    await stopConversationSandboxes(target)
  }
}

/**
 * Orgs that have any sandbox row (conversation, job or Workspace base): the
 * sweep decides what is due. The worker-start backstop schedules a sweep for
 * each, in case a chain was lost.
 */
export async function orgsWithSandboxes(): Promise<string[]> {
  const orgs = await getSystemDb()
    .select({ id: organizations.id })
    .from(organizations)
  const due: string[] = []
  for (const { id } of orgs) {
    try {
      const rows = await withOrgDbContext(id, () => listSandboxInstances({}))
      if (rows.length) due.push(id)
    } catch (error) {
      log.error({
        step: "conversation-sandbox-sweep-backstop",
        message: `Reading an org's sandboxes failed: ${String(error)}`,
        orgId: id,
      })
    }
  }
  return due
}

/**
 * The lifecycle sweep for one organization's conversation sandboxes:
 * - stop a running sandbox after 5 minutes unused (never while a turn or file
 *   read holds the conversation);
 * - delete a sandbox and its files 29 days after its last use
 *   (`CHAT_SANDBOX_DELETE_AFTER_MS`), when its conversation is gone, or
 *   when an earlier delete failed; committed work is pushed first;
 * - delete an ingest sandbox whose run finished or that is older than the
 *   shard limit (60 minutes);
 * - stop a pool session 12 minutes after it is ready.
 * Returns when the next sweep is due (an idle stop, a deletion, a retry), or
 * null when no sandbox is left. Workspace bases always schedule the next
 * sweep (see below).
 */
export async function sweepConversationSandboxes(
  orgId: string,
  now: Date = new Date(),
): Promise<{ stopped: number; deleted: number; nextSweepAt: Date | null }> {
  const retryAt =
    Math.floor(now.getTime() / RETRY_GRID_MS) * RETRY_GRID_MS + RETRY_GRID_MS
  // A deleted organization: its chain ends once its sandboxes are gone.
  const [org] = await getSystemDb()
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, orgId))
  if (!org) {
    // No lock: revoke every GitHub token that the organization left.
    const tokensLeft = await revokeRunGitTokens({ orgId, allOfOrg: true })
    const { deleted, left } = await destroyDeletedOrgSandboxes(orgId, now)
    return {
      stopped: 0,
      deleted,
      nextSweepAt: tokensLeft || left ? new Date(retryAt) : null,
    }
  }
  const { rows, bases, conversations } = await withOrgDbContext(
    orgId,
    async () => ({
      rows: await listSandboxInstances({ kind: "chat" }),
      bases: await listSandboxInstances({ kind: "base" }),
      conversations: new Set(
        (await listOrgConversationsForSandboxGc(orgId)).map((row) => row.id),
      ),
    }),
  )
  let stopped = 0
  let deleted = 0
  let next: number | null = null
  const dueAt = (at: number) => {
    next = next === null ? at : Math.min(next, at)
  }
  // Run tokens a turn end could not revoke (or a prepare left) go now.
  if (await revokeIdleRunGitTokens({ orgId }).catch(() => true)) dueAt(retryAt)
  if (await revokeFinishedIngestGitTokens({ orgId }).catch(() => true))
    dueAt(retryAt)
  const idleSince = new Date(now.getTime() - CHAT_SANDBOX_IDLE_STOP_MS)
  for (const row of rows) {
    const conversationId = row.conversationId
    // Workspace bases have no conversation; base cleanup owns them.
    if (!conversationId) continue
    const running =
      row.state === "live" && isRunningSandboxProvider(row.provider)
    const expired =
      row.state === "destroy_failed" ||
      !conversations.has(conversationId) ||
      now.getTime() - row.lastHeartbeatAt.getTime() >=
        CHAT_SANDBOX_DELETE_AFTER_MS ||
      // A stop would lose the files: an idle one is pushed and deleted.
      (running &&
        isRunningSandboxProvider(row.provider) &&
        !keepsFilesWhenStopped(row.provider) &&
        row.lastHeartbeatAt <= idleSince)
    // A stopped sandbox is deleted while its saved state still exists, so
    // the last push can resume it.
    if (!expired && !running) {
      dueAt(row.lastHeartbeatAt.getTime() + CHAT_SANDBOX_DELETE_AFTER_MS)
      continue
    }
    if (!expired && row.lastHeartbeatAt > idleSince) {
      dueAt(row.lastHeartbeatAt.getTime() + CHAT_SANDBOX_IDLE_STOP_MS)
      continue
    }
    try {
      const outcome = await withSandboxLockIfFree(
        orgId,
        `chat-thread:${conversationId}`,
        async () => {
          // First: commits that cannot be pushed keep the sandbox.
          if (row.provider === "nitro" && row.providerSandboxId)
            await closeIdleSessionVault(row.providerSandboxId)
          // Committed work reaches GitHub before the sandbox is deleted (also
          // when an earlier delete failed). An idle stop keeps the files, so
          // it needs nothing. Commits that no remote has keep the sandbox for
          // the next sweep, until its saved state would be gone anyway.
          const pushed =
            expired &&
            isRunningSandboxProvider(row.provider) &&
            row.providerSandboxId &&
            row.workspaceId &&
            row.revision
              ? await pushBeforeSandboxDelete({
                  orgId,
                  conversationId,
                  workspaceId: row.workspaceId,
                  provider: row.provider,
                  providerSandboxId: row.providerSandboxId,
                  baseSha: row.revision.sha,
                })
              : "done"
          if (
            pushed === "retry" &&
            now.getTime() - row.lastHeartbeatAt.getTime() <
              CHAT_SANDBOX_RETENTION_MS
          )
            return "unpushed"
          return expired
            ? destroyUnusedSandbox(row.id, orgId, row.lastHeartbeatAt)
            : (await stopSandboxRow(orgId, row.id, idleSince))
              ? "stopped"
              : "used"
        },
      )
      const result = outcome.busy ? "busy" : outcome.value
      if (result === "stopped") {
        stopped += 1
        dueAt(row.lastHeartbeatAt.getTime() + CHAT_SANDBOX_DELETE_AFTER_MS)
      } else if (result === "destroyed") deleted += 1
      else {
        // Busy, used since it was listed, unpushed commits, or a failed
        // delete: look again soon.
        log.info({
          step: "conversation-sandbox-sweep",
          message: `Sandbox kept for the next sweep (${result})`,
          sandboxId: row.id,
          conversationId,
          reason: result,
        })
        dueAt(retryAt)
      }
    } catch (error) {
      log.error({
        step: "conversation-sandbox-sweep",
        message: `Sandbox lifecycle step failed: ${String(error)}`,
        sandboxId: row.id,
      })
      dueAt(retryAt)
    }
  }
  // Ingest shards (ADR-052) have no idle stop. A shard's sandbox goes when its
  // run has finished or is unknown, when it is older than the shard limit, or
  // when an earlier delete failed. The shard lock (its thread id) keeps the
  // sandbox of a step that runs.
  try {
    const ingest = await withOrgDbContext(orgId, () =>
      listSandboxInstances({ kind: "ingest" }),
    )
    const unfinished = await unfinishedOrgWorkflowRunIds(
      orgId,
      INGESTION_V2_WORKFLOW_NAME,
      [...new Set(ingest.flatMap((row) => row.latestRunId ?? []))],
    )
    for (const row of ingest) {
      const startedAt = ingestShardStartedAt(row)
      if (
        row.state !== "destroy_failed" &&
        row.latestRunId &&
        unfinished.has(row.latestRunId) &&
        now.getTime() - startedAt < INGEST_SHARD_LIMIT_MS
      ) {
        dueAt(startedAt + INGEST_SHARD_LIMIT_MS)
        continue
      }
      try {
        const outcome = await withSandboxLockIfFree(
          orgId,
          row.conversationId ?? row.id,
          () => destroyUnusedSandbox(row.id, orgId, row.lastHeartbeatAt),
        )
        const result = outcome.busy ? "busy" : outcome.value
        if (result === "destroyed") {
          deleted += 1
          continue
        }
        log.info({
          step: "conversation-sandbox-sweep",
          message: `Ingest sandbox kept for the next sweep (${result})`,
          sandboxId: row.id,
          reason: result,
        })
      } catch (error) {
        log.error({
          step: "conversation-sandbox-sweep",
          message: `Deleting an ingest sandbox failed: ${String(error)}`,
          sandboxId: row.id,
        })
      }
      dueAt(retryAt)
    }
  } catch (error) {
    log.error({
      step: "conversation-sandbox-sweep",
      message: `Reading the ingest sandboxes failed: ${String(error)}`,
      orgId,
    })
    dueAt(retryAt)
  }
  // Pool sessions (CTX-1323): a ready one goes after its wait, a fill after
  // its lease, and a failed delete at once. AgentCore stops an idle session
  // after 15 minutes anyway.
  try {
    const pool = await withOrgDbContext(orgId, () =>
      listSandboxInstances({ kind: "pool" }),
    )
    for (const row of pool) {
      const due = poolRowDueAt(row)
      if (row.state !== "destroy_failed" && due > now.getTime()) {
        dueAt(due)
        continue
      }
      try {
        const result = await destroyUnusedSandbox(
          row.id,
          orgId,
          row.lastHeartbeatAt,
        )
        if (result === "destroyed") {
          deleted += 1
          continue
        }
        // A fill that finished since the list: its own wait applies.
        if (result === "used") {
          dueAt(now.getTime() + POOL_SESSION_TTL_MS)
          continue
        }
      } catch (error) {
        log.error({
          step: "conversation-sandbox-sweep",
          message: `Deleting a pool session failed: ${String(error)}`,
          sandboxId: row.id,
        })
      }
      dueAt(retryAt)
    }
  } catch (error) {
    log.error({
      step: "conversation-sandbox-sweep",
      message: `Reading the pool sessions failed: ${String(error)}`,
      orgId,
    })
    dueAt(retryAt)
  }
  // Bases whose conversations are gone (deleted above, or long ago) go too.
  // Skipped when the agent image cannot be read: a daemon blip never deletes
  // the base new conversations should use.
  const workspacesWithBases = new Set(bases.map((row) => row.workspaceId))
  let agent: SandboxAgent | null = null
  if (workspacesWithBases.size)
    agent = await currentSandboxAgent().catch((error: unknown) => {
      log.warn({
        step: "workspace-base-cleanup",
        message: `Skipping base cleanup: the agent image is unreadable: ${String(error)}`,
        orgId,
      })
      return null
    })
  for (const workspaceId of agent ? workspacesWithBases : []) {
    try {
      if (agent)
        await collectUnusedWorkspaceBases({ orgId, workspaceId, agent, now })
    } catch (error) {
      log.error({
        step: "conversation-sandbox-sweep",
        message: `Deleting unused Workspace bases failed: ${String(error)}`,
        workspaceId,
      })
    }
  }
  // Each base left schedules the org's next sweep, so a dormant org's
  // bases still go: a live base at its retention end, a build at its lease
  // end, a failed delete at the next retry. A time already past (a lapsed
  // lease, a skipped cleanup) becomes the next retry: sweeps are keyed by
  // minute, so a past time would not run again.
  const left = bases.length
    ? await withOrgDbContext(orgId, () => listSandboxInstances({}))
    : []
  for (const base of left) {
    if (base.kind !== "base") continue
    const own =
      base.state === "live"
        ? base.lastHeartbeatAt.getTime() + CHAT_SANDBOX_RETENTION_MS
        : base.state === "building"
          ? base.lastHeartbeatAt.getTime() + BASE_BUILD_LEASE_MS
          : base.state === "destroy_failed"
            ? retryAt
            : null
    if (own !== null) dueAt(Math.max(own, retryAt))
  }
  if (stopped || deleted)
    log.info({
      step: "conversation-sandbox-sweep",
      message: `Stopped ${stopped} idle and deleted ${deleted} expired sandboxes`,
      orgId,
      stopped,
      deleted,
    })
  return {
    stopped,
    deleted,
    nextSweepAt: next === null ? null : new Date(next),
  }
}
