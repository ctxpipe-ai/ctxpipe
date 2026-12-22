import { assertNotInOrgDbContext, withOrgDbContext } from "../../db/client.js"
import {
  deleteSandboxInstance,
  getDesiredWorkspaceRevision,
  getSandboxInstance,
  listSandboxInstances,
  ownershipOf,
  persistSandboxInstance,
  type SandboxInstanceRecord,
} from "../../models/workspaces.js"
import { log } from "../../observability/logger.js"
import {
  CHAT_SANDBOX_RETENTION_MS,
  shouldDestroyJobSandbox,
} from "./chat-lifecycle.js"
import { poolRowDueAt } from "./chat-sandbox-pool.js"
import { postgresSandboxLocks } from "./sandbox-lock-store.js"
import { destroyDetachedProviderSandbox } from "./sandbox-provider.js"
import {
  deleteWorkspaceBaseArtifacts,
  type SandboxAgent,
} from "./workspace-base-providers.js"
import { readyBases } from "./workspace-sandbox-base.js"

/**
 * Delete the Workspace's bases no new sandbox will start from. The current
 * base is the newest ready one for the deployment's agent image and the
 * Workspace binding.
 * - Builds past their lease, and failed deletes.
 * - Every other base at once (a stopped container restarts without its
 *   image, measured; the daemon refuses while a running one uses it, and
 *   the row waits for a later sweep), and the current one once no sandbox
 *   started from it for 30 days.
 * Runs under the Workspace lock, which new sandboxes take to choose their
 * base. `agent` is the deployment's provider and agent image; the caller
 * skips cleanup when it cannot be read (a daemon blip never deletes the base
 * new conversations should use).
 */
export async function collectUnusedWorkspaceBases(input: {
  orgId: string
  workspaceId: string
  agent: SandboxAgent
  now?: Date
}): Promise<number> {
  const { orgId, workspaceId, agent: current } = input
  const now = input.now ?? new Date()
  return postgresSandboxLocks(orgId).withLock(
    `workspace-sandboxes:${workspaceId}`,
    async (signal) => {
      const { rows, desired } = await withOrgDbContext(orgId, async () => ({
        rows: await listSandboxInstances({ workspaceId }),
        desired: await getDesiredWorkspaceRevision(workspaceId, "read", orgId),
      }))
      const bases = rows.filter((row) => row.kind === "base")
      const ready = desired ? readyBases(bases, current, desired) : []
      const at = now.getTime()
      let deleted = 0
      for (const base of bases) {
        const due =
          (base.state === "building" && !base.leaseHeld) ||
          base.state === "destroy_failed" ||
          (base.state === "live" &&
            (base.id !== ready[0]?.id ||
              at - base.lastHeartbeatAt.getTime() >= CHAT_SANDBOX_RETENTION_MS))
        if (!due) continue
        signal.throwIfAborted()
        if ((await destroyWorkspaceSandboxUnderFence(base.id, orgId)) === true)
          deleted += 1
      }
      return deleted
    },
  )
}

/** Share allocation's workspace fence, including idle and direct cleanup calls. */
export async function destroyWorkspaceSandbox(
  id: string,
  orgId?: string | null,
): Promise<boolean> {
  assertNotInOrgDbContext()
  const initial = await getSandboxInstance(id, orgId)
  if (!initial) return true
  const destroyed = await postgresSandboxLocks(initial.orgId).withLock(
    `workspace-sandboxes:${initial.workspaceId}`,
    () => destroyWorkspaceSandboxUnderFence(id, initial.orgId),
  )
  return destroyed === true
}

/**
 * Delete a sandbox past retention unless something used it after `lastUse`,
 * checked under its own lock so a resume in flight is never deleted.
 */
export async function destroyUnusedSandbox(
  id: string,
  orgId: string,
  lastUse: Date,
): Promise<"destroyed" | "used" | "failed"> {
  assertNotInOrgDbContext()
  const initial = await getSandboxInstance(id, orgId)
  if (!initial) return "destroyed"
  const outcome = await postgresSandboxLocks(orgId).withLock(
    `workspace-sandboxes:${initial.workspaceId}`,
    () =>
      destroyWorkspaceSandboxUnderFence(
        id,
        orgId,
        (row) => row.lastHeartbeatAt.getTime() !== lastUse.getTime(),
      ),
  )
  return outcome === "kept" ? "used" : outcome ? "destroyed" : "failed"
}

/**
 * The caller owns the workspace fence; native key and image locks stay inside
 * it. `keep` is checked under the sandbox's own lock.
 */
async function destroyWorkspaceSandboxUnderFence(
  id: string,
  orgId: string,
  keep?: (row: SandboxInstanceRecord) => boolean,
): Promise<boolean | "kept"> {
  const initial = await getSandboxInstance(id, orgId)
  if (!initial) return true
  return postgresSandboxLocks(initial.orgId).withLock(
    `sandbox:${id}`,
    async (signal): Promise<boolean | "kept"> => {
      const stored = await getSandboxInstance(id, initial.orgId)
      if (!stored) return true
      if (keep?.(stored)) return "kept"
      return destroyStoredSandbox(stored, signal)
    },
  )
}

/**
 * Delete the provider sandbox (or the base's image) and then the row. A
 * failed delete marks the row `destroy_failed` for a later sweep.
 */
async function destroyStoredSandbox(
  stored: SandboxInstanceRecord,
  signal?: AbortSignal,
): Promise<boolean> {
  if (stored.kind === "base") {
    signal?.throwIfAborted()
    try {
      // A running container still uses the image: kept for a later sweep.
      if ((await deleteWorkspaceBaseArtifacts(stored)) === "in-use")
        return false
    } catch (error) {
      signal?.throwIfAborted()
      await persistSandboxInstance(
        { ...stored, state: "destroy_failed" },
        ownershipOf(stored),
      )
      log.error({
        step: "destroy-workspace-base",
        sandboxId: stored.id,
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
    signal?.throwIfAborted()
    await deleteSandboxInstance(stored.id, stored.orgId, ownershipOf(stored))
    return true
  }
  signal?.throwIfAborted()
  try {
    if (stored.providerSandboxId)
      await destroyDetachedProviderSandbox({
        provider: stored.provider,
        providerSandboxId: stored.providerSandboxId,
      })
  } catch (error) {
    signal?.throwIfAborted()
    await persistSandboxInstance({ ...stored, state: "destroy_failed" })
    log.error({
      step: "destroy-native-workspace-sandbox",
      sandboxId: stored.id,
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
  signal?.throwIfAborted()
  await deleteSandboxInstance(stored.id, stored.orgId, ownershipOf(stored))
  return true
}

/** Bases last: a Docker daemon keeps an image that a container still uses. */
const basesLast = (rows: SandboxInstanceRecord[]) => [
  ...rows.filter((row) => row.kind !== "base"),
  ...rows.filter((row) => row.kind === "base"),
]

/**
 * Delete each sandbox that a deleted organization left (its delete keeps the
 * Workspaces and their sandbox rows). No lock: the lock rows need the
 * organization row, and nothing can start a turn, a write or a new pool fill
 * for the organization. A pool fill that was in flight at the delete keeps
 * its row until its lease ends, because the fill writes its row again. A row
 * that is kept or that failed stays for the next sweep.
 */
export async function destroyDeletedOrgSandboxes(
  orgId: string,
  now: Date,
): Promise<{ deleted: number; left: number }> {
  assertNotInOrgDbContext()
  const rows = await withOrgDbContext(orgId, () => listSandboxInstances({}))
  let deleted = 0
  for (const row of basesLast(rows)) {
    if (
      row.kind === "pool" &&
      row.state === "building" &&
      poolRowDueAt(row) > now.getTime()
    )
      continue
    try {
      if (await destroyStoredSandbox(row)) deleted += 1
    } catch (error) {
      log.error({
        step: "destroy-deleted-org-sandbox",
        sandboxId: row.id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return { deleted, left: rows.length - deleted }
}

async function destroyRows(
  rows: SandboxInstanceRecord[],
  failClosed = false,
  underFence = false,
): Promise<number> {
  let destroyed = 0
  for (const row of basesLast(rows)) {
    const destroy = underFence
      ? destroyWorkspaceSandboxUnderFence
      : destroyWorkspaceSandbox
    if (await destroy(row.id, row.orgId)) destroyed += 1
    else if (failClosed)
      throw new Error(`Sandbox ${row.id} could not be destroyed`)
  }
  return destroyed
}

export async function destroySandboxesForConversation(
  conversationId: string,
): Promise<number> {
  return destroyRows(
    await listSandboxInstances({ conversationId, kind: "chat" }),
  )
}

export async function withDestroyedConversationSandboxes<T>(
  input: { conversationId: string; orgId: string; workspaceId: string },
  fn: () => Promise<T>,
): Promise<T> {
  return postgresSandboxLocks(input.orgId).withLock(
    `workspace-sandboxes:${input.workspaceId}`,
    async (signal) => {
      const rows = await withOrgDbContext(input.orgId, () =>
        listSandboxInstances({
          conversationId: input.conversationId,
          kind: "chat",
        }),
      )
      await destroyRows(rows, true, true)
      signal.throwIfAborted()
      return withOrgDbContext(input.orgId, fn)
    },
  )
}

export async function destroySandboxesForWorkspace(
  workspaceId: string,
  kind: "chat" | "job" | "any" = "any",
): Promise<number> {
  return destroyRows(
    await listSandboxInstances({
      workspaceId,
      kind: kind === "any" ? undefined : kind,
    }),
  )
}

export async function withDestroyedWorkspaceSandboxes<T>(
  input: { workspaceId: string; orgId: string },
  fn: (remaining: SandboxInstanceRecord[]) => Promise<T>,
): Promise<T> {
  return postgresSandboxLocks(input.orgId).withLock(
    `workspace-sandboxes:${input.workspaceId}`,
    async (signal) => {
      const rows = await withOrgDbContext(input.orgId, () =>
        listSandboxInstances({ workspaceId: input.workspaceId }),
      )
      await destroyRows(rows, true, true)
      signal.throwIfAborted()
      return withOrgDbContext(input.orgId, async () =>
        fn(await listSandboxInstances({ workspaceId: input.workspaceId })),
      )
    },
  )
}

export function jobSandboxesDueForDestroy(input: {
  workspaces: ReadonlyArray<{
    id: string
    lastJobAt: Date | null
    desiredUrlChanged?: boolean
    runningOrQueued?: boolean
  }>
  now: Date
}): string[] {
  return input.workspaces
    .filter((row) =>
      shouldDestroyJobSandbox({
        desiredUrlChanged: row.desiredUrlChanged ?? false,
        runningOrQueued: row.runningOrQueued ?? false,
        lastJobAt: row.lastJobAt,
        now: input.now,
      }),
    )
    .map((row) => row.id)
}
