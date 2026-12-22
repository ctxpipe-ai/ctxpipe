import {
  defineSandbox,
  type SandboxHandle,
  type SandboxProvider,
  type WorkspaceDefinition,
} from "@tanstack/ai-sandbox"

import { getSandboxInstance } from "../../models/workspaces.js"
import { log } from "../../observability/logger.js"
import { scheduleConversationSandboxSweep } from "../../openworkflow/workflows/conversation-sandbox-sweep.js"
import {
  INGEST_SHARD_LIMIT_MS,
  ingestSandboxThreadId,
  ingestShardStartedAt,
} from "./chat-lifecycle.js"
import { withIngestSandboxSlots } from "./conversation-sandbox-lifecycle.js"
import { postgresSandboxInstanceStore } from "./sandbox-instance-store.js"
import { postgresSandboxLocks } from "./sandbox-lock-store.js"
import type { SandboxProvider as SandboxProviderName } from "./sandbox-provider.js"

/**
 * The sandbox of one ingest shard (ADR-052): the second stock definition
 * beside chat, `workspace-ingest:<image>`, on the chat store and locks.
 * `provider` is the ingest provider (T03) for the deployment's `isolation`.
 * Docker and AgentCore sandboxes take the org's slots (at most 40 ingest of the
 * 50). An unsandboxed run, which only an operator can select, takes none.
 * A start at capacity fails, and its workflow waits (`runSandboxStep`).
 * Waiters have no order: a start takes the first slot it sees free. The
 * 60 minutes of the shard start when it has its slot.
 *
 * The sandbox is a cache: git holds each finished step. It has no idle stop.
 * It goes at `destroy()` after the run's last sandbox step, at the org
 * sweep when its run has finished or the shard limit has passed, or at the
 * first step after the shard limit (`ensureExisting`).
 *
 * `workspaceId` is a Workspace of the run; the row is deleted with it.
 */
export function ingestSandbox(input: {
  orgId: string
  workspaceId: string
  runId: string
  shard: number
  isolation: SandboxProviderName
  provider: SandboxProvider
  image: string
  workspace?: WorkspaceDefinition
  signal?: AbortSignal
}) {
  const threadId = ingestSandboxThreadId(input.runId, input.shard)
  const running = input.isolation === "unsandboxed" ? null : input.isolation
  const definition = defineSandbox({
    id: `workspace-ingest:${input.image}`,
    provider: running
      ? withIngestSandboxSlots(input.provider, {
          orgId: input.orgId,
          workspaceId: input.workspaceId,
          threadId,
          runId: input.runId,
          provider: running,
          image: input.image,
        })
      : input.provider,
    workspace: input.workspace,
    lifecycle: { reuse: "thread", snapshot: "none", destroyOnComplete: false },
  })
  const abortController = new AbortController()
  if (input.signal?.aborted) abortController.abort(input.signal.reason)
  else
    input.signal?.addEventListener(
      "abort",
      () => abortController.abort(input.signal?.reason),
      { once: true },
    )
  if (!running)
    log.warn({
      step: "ingest-sandbox",
      message:
        "Ingest runs unsandboxed: it takes no sandbox slot and has no closed egress",
      orgId: input.orgId,
      runId: input.runId,
    })
  const ctx = {
    threadId,
    runId: input.runId,
    store: postgresSandboxInstanceStore({
      orgId: input.orgId,
      workspaceId: input.workspaceId,
      kind: "ingest",
      conversationId: threadId,
      image: input.image,
      provider: running ?? "local-process",
    }),
    locks: postgresSandboxLocks(
      input.orgId,
      abortController,
      `workspace-sandboxes:${input.workspaceId}`,
    ),
    signal: abortController.signal,
    tenant: { userId: undefined, orgId: input.orgId },
    adapterName: "opencode",
  }
  const key = definition.key(ctx)
  return {
    threadId,
    key,
    /**
     * Attach to the shard's sandbox, or create it. At capacity this rejects
     * with `IngestSandboxSlotsFull`, and holds no slot and no row. An abort
     * rejects with `signal.reason`, wherever the start was.
     */
    async ensure(): Promise<SandboxHandle> {
      const handle = await definition.ensure(ctx)
      await scheduleShardSweep(input.orgId, key)
      return handle
    },
    /**
     * Attach to the shard's sandbox if it exists and is younger than the
     * shard limit; never create one. The caller holds the shard lock, so
     * the sweep cannot delete a sandbox while steps run one after the other.
     * Thus this deletes a sandbox at the shard limit: its proxy session ends
     * 15 minutes after the limit, and a step on it could outlive the session.
     * Each Git fetch then fails with exit code 128 (CTX-1515). The next
     * `ensure()` makes a new sandbox with a new session.
     */
    async ensureExisting(): Promise<SandboxHandle | null> {
      const row = await getSandboxInstance(key, input.orgId)
      if (
        row &&
        Date.now() - ingestShardStartedAt(row) >= INGEST_SHARD_LIMIT_MS
      ) {
        await definition.destroy(ctx)
        return null
      }
      return definition.ensureExisting(ctx)
    },
    /** Delete the shard's sandbox and its row. */
    destroy: () => definition.destroy(ctx),
  }
}

/**
 * The sweep deletes the sandbox at the shard limit, also when no later step
 * comes. A failed schedule is logged: the worker-start sweep is the backstop.
 */
async function scheduleShardSweep(orgId: string, key: string): Promise<void> {
  try {
    const row = await getSandboxInstance(key, orgId)
    if (!row) return
    await scheduleConversationSandboxSweep(
      orgId,
      new Date(ingestShardStartedAt(row) + INGEST_SHARD_LIMIT_MS),
    )
  } catch (error) {
    log.error({
      step: "ingest-sandbox-sweep-schedule",
      message: `Scheduling the ingest sandbox sweep failed: ${String(error)}`,
      orgId,
    })
  }
}
