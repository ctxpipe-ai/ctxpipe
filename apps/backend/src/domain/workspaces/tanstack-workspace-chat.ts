import { randomUUID } from "node:crypto"
import { createServer } from "node:net"

import {
  type ChatMiddleware,
  chat,
  convertMessagesToModelMessages,
  defineChatMiddleware,
  type ModelMessage,
  type StreamChunk,
  type UIMessage,
} from "@tanstack/ai"
import { opencodeText } from "@tanstack/ai-opencode"
import { withPersistence } from "@tanstack/ai-persistence"
import {
  createSecrets,
  defineSandbox,
  defineWorkspace,
  getSandbox,
  gitSource,
  SandboxCapability,
  type SandboxHandle,
  type SandboxProvider,
  type WorkspaceDefinition,
  withSandbox,
} from "@tanstack/ai-sandbox"
import { dockerSandbox } from "@tanstack/ai-sandbox-docker"
import { localProcessSandbox } from "@tanstack/ai-sandbox-local-process"
import { eq } from "drizzle-orm"

import { parseEnv } from "../../config/env.js"
import { isSelfHost } from "../../config/self-host.js"
import { getSystemDb } from "../../db/client.js"
import { organizations } from "../../db/schema/auth.js"
import { DOCS_URL } from "../../lib/docs-url.js"
import { loadConversationTurns } from "../../models/conversation-messages.js"
import { saveConversationTurnChanges } from "../../models/conversation-turn-changes.js"
import { getRepoReadCloneToken } from "../../models/github-installation.js"
import {
  heartbeatSandboxInstance,
  SandboxInstanceOwnershipConflict,
} from "../../models/workspace-sandboxes.js"
import { getLogger, log } from "../../observability/logger.js"
import { AgentVaultUnavailableError, type RunVault } from "./agent-vault.js"
import {
  WORKSPACE_CHAT_CLONE_BRANCH_SECRET,
  WORKSPACE_CHAT_CLONE_SHA_SECRET,
  WORKSPACE_CHAT_CLONE_TOKEN_SECRET,
  WORKSPACE_CHAT_CLONE_URL_SECRET,
  hostedSizeCapCommand,
  WORKSPACE_CHAT_DOCKER_SETUP,
  WORKSPACE_CHAT_OPENCODE_PORT,
  WORKSPACE_CHAT_SANDBOX_SETUP,
  WORKSPACE_CHAT_SESSION_BRANCH_SECRET,
  WORKSPACE_CHAT_THREAD_SETUP,
  workspaceChatDockerImage,
  workspaceChatRuntimeConfig,
} from "./chat-runtime.js"
import {
  requestChatSandboxPoolFill,
  withPoolClaim,
} from "./chat-sandbox-pool.js"
import { originUrlWithoutCredentials } from "./clone-credentials.js"
import {
  conversationTurnFiles,
  pruneConversationTurnSnapshots,
  snapshotConversationTurn,
  type TurnSnapshot,
  turnSnapshotKey,
} from "./conversation-diff.js"
import {
  SandboxCapacityError,
  withConversationSandboxSlots,
} from "./conversation-sandbox-lifecycle.js"
import { checkoutSessionBranch } from "./conversation-session-branch.js"
import { nameConversationIfUnnamed } from "./conversation-title.js"
import {
  type DockerRunVault,
  type NitroTurnVault,
  nitroTurnVault,
  openDockerRunVault,
  withGithubBeforeNetworkGit,
} from "./docker-run-vault.js"
import { adaptTanstackHandle, SANDBOX_GIT_GUARD } from "./job-sandbox.js"
import type { JobSandboxHandle } from "./job-worktree.js"
import { createChunkMasker, maskCredentials } from "./mask-credentials.js"
import { nitroRuntime } from "./nitro-runtime.js"
import { withOpencodeWarmup } from "./opencode-warmup.js"
import { type WorkspaceRevision, workspaceRevisionSchema } from "./revision.js"
import { workspaceRootPath } from "./root-path.js"
import { recordedRunGitToken, revokeRunGitTokens } from "./run-git-tokens.js"
import { isHostedProvider } from "./sandbox-callback-host.js"
import { modelProxyCredentialRules } from "./sandbox-credential-rules.js"
import { postgresSandboxInstanceStore } from "./sandbox-instance-store.js"
import {
  enterSandboxLifecycleContext,
  flushSandboxSetupMarks,
  markSandboxLifecycle,
  setSandboxLifecycleScope,
  timedSandboxProvider,
  timeSandboxLifecycle,
  wrapSandboxSetupCommand,
} from "./sandbox-lifecycle-timing.js"
import {
  postgresSandboxLocks,
  workspaceLockUntilCreated,
} from "./sandbox-lock-store.js"
import {
  stopEarlierTurnProcesses,
  stopNodeProcessesAsRoot,
  withOpencodeServeRetry,
  withOwnerWatchdog,
} from "./sandbox-process-guards.js"
import {
  configuredAgentCoreProvider,
  discoverSandboxProvider,
  remoteDockerHost,
  type SandboxProvider as SandboxProviderName,
  turnAgentPassword,
  withDockerAgentPort,
  withProxyCa,
  withSessionOnlyEnv,
} from "./sandbox-provider.js"
import { sandboxAgentImage } from "./workspace-base-providers.js"
import {
  conversationRenameChunk,
  type WorkspaceChatWireFormat,
  withAnswerRequired,
  workspaceChatRunStartedChunk,
  workspaceChatSandboxSetupChunk,
} from "./workspace-chat-agui.js"
import {
  sandboxCallbackHost,
  workspaceChatCallbackMiddleware,
} from "./workspace-chat-callback.js"
import { workspaceChatEngineTools } from "./workspace-chat-engine-tools.js"
import { workspaceChatCompletionsBaseUrl } from "./workspace-chat-model-proxy.js"
import {
  WORKSPACE_CHAT_CREDENTIAL_PLACEHOLDER,
  WORKSPACE_CHAT_OPENCODE_JSON_SECRET,
  workspaceChatLocalProcessPassEnv,
  workspaceChatOpenCodeContract,
  writeWorkspaceChatOpenCodeConfig,
} from "./workspace-chat-opencode-contract.js"
import {
  messagesForOpenCodeChat,
  openCodeTrailingUserMiddleware,
} from "./workspace-chat-opencode-messages.js"
import { loadWorkspaceChatOrientation } from "./workspace-chat-orientation.js"
import {
  beginWorkspaceChatTurn,
  finishWorkspaceChatTurn,
  iterateInWorkspaceChatTurn,
  markWorkspaceChatFirstShownToken,
  workspaceChatOtelMiddleware,
} from "./workspace-chat-otel.js"
import { workspaceChatPersistence } from "./workspace-chat-persistence.js"
import { withOrderedTranscript } from "./workspace-chat-reasoning-steps.js"
import { updateConversationSandboxRevision } from "./workspace-chat-revision-transition.js"
import {
  mintWorkspaceChatRunCapability,
  type WorkspaceChatRunCapabilityPurpose,
} from "./workspace-chat-run-capability.js"
import { holdWorkspaceChatTurn } from "./workspace-chat-thread-lock.js"
import {
  baseForNewSandbox,
  startingFromBase,
} from "./workspace-sandbox-base.js"
import { githubRepoFullNameFromWorkspaceUrl } from "./write-status.js"

type TanstackWorkspaceChatMessage = {
  id?: string
  role: string
  content?: unknown
  parts?: unknown[]
  createdAt?: Date
}

export type TanstackWorkspaceChatInput = {
  conversationId: string
  prompt: string
  messages?: TanstackWorkspaceChatMessage[]
  threadId?: string
  runId?: string
  abortSignal?: AbortSignal
  orgId: string
  orgSlug?: string
  /** The person who sent the turn; telemetry only. */
  userId?: string
  /** The conversation source (`ui`, `mcp`, ...); telemetry only. */
  source?: string | null
  workspaceId: string
  desiredUrl?: string
  desiredSha?: string | null
  desiredGeneration?: number
  githubConnectionId?: string | null
  defaultBranch?: string
  /**
   * The base branch of the conversation when it is not the default branch
   * (ADR-071). `desiredSha` is then a tip of this branch.
   */
  baseBranch?: string | null
  /** Workspace root folder; absent for the repository root. */
  rootPath?: string
  lastBranch?: string | null
  ref?: string
  writeStatus: string
  /**
   * Test fixtures only: the clone token for a remote that is not on GitHub
   * (a local Git server). The backend never sets it; it is not recorded.
   */
  cloneToken?: string
  onFinish?: () => Promise<void> | void
  onError?: () => Promise<void> | void
  onUserPersist?: () => Promise<void> | void
  resolveRuntime?: () => Promise<Partial<TanstackWorkspaceChatInput>>
  wireFormat?: WorkspaceChatWireFormat
}

/** Counters for contract tests: how often a sandbox was ensured. */
export const workspaceChatDockerOwnership = {
  ensures: 0,
  reset() {
    this.ensures = 0
  },
}

/**
 * One stock definition per request. The sandbox key covers the conversation,
 * the Workspace's repository and default branch, and the key image (the
 * Docker chat image, or a fixed AgentCore value). The commit, the credentials
 * and the Workspace base a sandbox started from are not part of it, so a
 * conversation keeps its sandbox while the default branch moves (option D)
 * and when its Workspace gets a new base.
 */
export function conversationSandboxDefinition(input: {
  provider: SandboxProvider
  workspace: WorkspaceDefinition
  image: string
  revision: WorkspaceRevision
  conversationId: string
  /**
   * Runs after each `ensure` that gives a sandbox: the prepare's and the
   * turn's (`withSandbox` calls this `ensure`). It must not throw.
   */
  onEnsured?: () => void
}) {
  const definition = defineSandbox({
    // A relinked Workspace (new generation or connection) gets new sandboxes.
    id: `workspace-chat:${input.image}:${input.revision.generation}:${input.revision.remote.connectionId ?? ""}`,
    provider: timedSandboxProvider(input.provider),
    workspace: input.workspace,
    lifecycle: {
      reuse: "thread",
      snapshot: "none",
      destroyOnComplete: false,
    },
    hooks: {
      onReady: async (ready: SandboxHandle) => {
        await flushSandboxSetupMarks(ready)
        setSandboxLifecycleScope("chat")
        markSandboxLifecycle("sandbox-ready", { sandboxId: ready.id })
        log.info({
          step: "workspace-chat-sandbox-ready",
          message: `workspace chat sandbox ready ${ready.id}`,
          conversationId: input.conversationId,
          sandboxId: ready.id,
        })
      },
    },
  })
  const ensure = definition.ensure.bind(definition)
  const ensureExisting = definition.ensureExisting.bind(definition)
  definition.ensure = (async (ctx) => {
    workspaceChatDockerOwnership.ensures += 1
    const handle = await timeSandboxLifecycle("ensure", () => ensure(ctx), {
      conversationId: ctx.threadId,
    })
    input.onEnsured?.()
    return handle
  }) as typeof definition.ensure
  definition.ensureExisting = ((ctx) => {
    workspaceChatDockerOwnership.ensures += 1
    return timeSandboxLifecycle("ensure-existing", () => ensureExisting(ctx), {
      conversationId: ctx.threadId,
    })
  }) as typeof definition.ensureExisting
  return definition
}

export function conversationSandboxProvider(
  isolation: SandboxProviderName,
  /** This turn's OpenCode password (`turnAgentPassword`). */
  agentPassword: string,
  /** Docker: the Workspace base image a new sandbox starts from, if any. */
  baseImage: () => Promise<string | undefined>,
  /** Docker: the run's proxy CA, written into each sandbox before its clone. */
  proxyCaPem?: string,
  /** AgentCore: the Workspace whose warm pool a new sandbox claims from. */
  pool?: Parameters<typeof withPoolClaim>[1],
): SandboxProvider {
  // AgentCore: as Docker, the run's Agent Vault adds each credential. A new
  // session claims a pool session that holds the clone, or starts from git
  // (no Workspace base, ADR-061 decision 18).
  if (isolation === "agentcore") {
    const agentCore = withOpencodeWarmup(configuredAgentCoreProvider())
    // The turn stops each process of an earlier turn, also an earlier
    // OpenCode server, before it starts OpenCode (`stopEarlierTurnProcesses`).
    return withProxyCa(
      withSessionOnlyEnv(
        withDockerAgentPort(pool ? withPoolClaim(agentCore, pool) : agentCore, {
          agentPassword,
        }),
      ),
      proxyCaPem,
    )
  }
  if (isolation === "unsandboxed")
    return withOpencodeServeRetry(
      withOwnerWatchdog(
        localProcessSandbox({
          passEnv: workspaceChatLocalProcessPassEnv(),
        }),
      ),
    )
  return withProxyCa(
    withSessionOnlyEnv(
      withDockerAgentPort(
        startingFromBase({
          make: (image) =>
            dockerSandbox({
              image: image ?? workspaceChatDockerImage(),
              publishPorts: [WORKSPACE_CHAT_OPENCODE_PORT],
              dockerodeOptions: { timeout: 120_000 },
            }),
          baseImage,
        }),
        {
          agentPassword,
          daemonHost: remoteDockerHost(),
        },
      ),
    ),
    proxyCaPem,
  )
}

/**
 * Nitro conversation sandboxes: a session is a pool task with its own vault
 * (ADR-082). No warm pool and no Workspace base; the session agent writes
 * the proxy CA and gives each command the proxy env of the session vault.
 * With `vault`, the turn's rules go into the session vault when the turn has
 * its sandbox. On a resumed session, each process of an earlier turn stops
 * first: such a process must not get this turn's rules.
 */
export function nitroConversationProvider(input: {
  sessions: SandboxProvider
  /** The handle of a session whose commands run as root. */
  root: (sessionId: string) => Pick<SandboxHandle, "process">
  /** This turn's OpenCode password (`turnAgentPassword`). */
  agentPassword: string
  vault?: NitroTurnVault
}): SandboxProvider {
  const { sessions, vault } = input
  const bound: SandboxProvider = vault
    ? {
        ...sessions,
        create: async (options) => {
          const handle = await sessions.create(options)
          try {
            await vault.bind(handle.id)
          } catch (error) {
            // A session that cannot get its rules ends: no task stays
            // claimed with no owner.
            await sessions.destroy({ id: handle.id }).catch(() => undefined)
            throw error
          }
          return handle
        },
        resume: async (options) => {
          const handle = await sessions.resume(options)
          if (!handle) return handle
          await stopNodeProcessesAsRoot(input.root(handle.id))
          await vault.bind(handle.id)
          return handle
        },
      }
    : sessions
  return withSessionOnlyEnv(
    withDockerAgentPort(bound, { agentPassword: input.agentPassword }),
  )
}

function abortControllerFrom(signal?: AbortSignal): AbortController {
  const abortController = new AbortController()
  if (!signal) return abortController
  if (signal.aborted) abortController.abort(signal.reason)
  else {
    signal.addEventListener(
      "abort",
      () => abortController.abort(signal.reason),
      {
        once: true,
      },
    )
  }
  return abortController
}

/** Snapshot refs of this many newest turns stay in the sandbox. */
const KEPT_TURN_SNAPSHOTS = 50

/**
 * A slow snapshot (a very large work tree) must not hold the turn: after
 * 10 s the turn gets no changed-files card, and the caller logs a warning.
 */
function withTurnSnapshotTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("The turn snapshot timed out after 10 s")),
        10_000,
      )
    }),
  ]).finally(() => clearTimeout(timer))
}

export async function* streamTanstackWorkspaceChat(
  input: TanstackWorkspaceChatInput,
): AsyncGenerator<StreamChunk> {
  // One run id for the whole turn: the stream events, the stored run, the
  // telemetry turn, and the run capabilities.
  const turnId = input.runId ?? randomUUID()
  const turnContext = beginWorkspaceChatTurn(input.conversationId, turnId, {
    orgId: input.orgId,
    orgSlug: input.orgSlug,
    workspaceId: input.workspaceId,
    userId: input.userId,
    source: input.source,
  })
  enterSandboxLifecycleContext(input.conversationId)
  try {
    yield* iterateInWorkspaceChatTurn(
      turnContext,
      streamTanstackWorkspaceChatBody({ ...input, runId: turnId }),
    )
  } catch (error) {
    finishWorkspaceChatTurn(turnId, {
      error: error instanceof Error ? error.message : String(error),
    })
    // The stream response sends the message of a thrown error to the client.
    if (error instanceof Error) error.message = maskCredentials(error.message)
    throw error
  } finally {
    finishWorkspaceChatTurn(turnId)
  }
}

async function* streamTanstackWorkspaceChatBody(
  input: TanstackWorkspaceChatInput & { runId: string },
): AsyncGenerator<StreamChunk> {
  const turnId = input.runId
  yield workspaceChatRunStartedChunk({
    threadId: input.conversationId,
    runId: turnId,
  })
  yield workspaceChatSandboxSetupChunk("starting")
  const resolved = input.resolveRuntime ? await input.resolveRuntime() : {}
  const turn = { ...input, ...resolved, runId: turnId }
  await turn.onUserPersist?.()
  const prepared = await startWorkspaceChat(turn)
  if (!prepared.ok) throw new Error(prepared.error)
  // The title starts when the run is accepted (its first event). A rejected
  // run must not spend a model call or rename the conversation.
  let titleStarted = false
  let titleName: string | null = null
  // The chat runs, and releases the conversation, only once it is read. A
  // client that leaves before that, or a chat that fails before its end
  // hooks run, would keep the conversation locked. After the end hooks,
  // `abortRun` and `failRun` do nothing.
  let failure: unknown
  try {
    yield workspaceChatSandboxSetupChunk("ready")
    const masked = createChunkMasker()
    let failed = false
    for await (const chunk of prepared.stream) {
      const typed = chunk as StreamChunk
      // RUN_ERROR ends the run. The chat engine can send more events of the
      // failed run after it: for example, a file event of the sandbox
      // watcher, which stops only in the error hooks of the engine. The
      // stream sends none of them (CTX-1786). The UI reads no sandbox file
      // events.
      if (failed) continue
      if (typed.type === "RUN_STARTED") {
        if (!titleStarted) {
          titleStarted = true
          void saveConversationTitle(turn).then((name) => {
            titleName = name
          })
        }
        continue
      }
      if (typed.type === "RUN_ERROR") {
        failed = true
        // The turn log and the turn span record the error of the run.
        finishWorkspaceChatTurn(turnId, { error: typed.message })
        await turn.onError?.()
      }
      if (typed.type === "RUN_FINISHED") {
        // The final event does not wait for the title. A title that is not
        // ready yet is still saved. The stream sends no rename for it, so the
        // client reads the conversation until it has a name.
        if (titleName) yield conversationRenameChunk(titleName)
        await turn.onFinish?.()
      }
      if (
        typed.type === "TEXT_MESSAGE_CONTENT" ||
        typed.type === "REASONING_MESSAGE_CONTENT" ||
        typed.type === "TOOL_CALL_START"
      )
        markWorkspaceChatFirstShownToken(turnId)
      // Tool arguments, tool output and model text can repeat a credential.
      yield* masked.push(typed)
    }
    yield* masked.end()
  } catch (error) {
    failure = error
    throw error
  } finally {
    await (failure === undefined
      ? prepared.abortRun()
      : prepared.failRun(failure))
  }
}

/** Conversations that have a title call in flight in this process. */
const titlesInFlight = new Set<string>()

/**
 * Name an unnamed conversation from the prompt, in parallel with the turn.
 * The model call (about 2 s) usually ends before the answer does. The work
 * is not bound to the stream, so a client that goes away does not stop it.
 * A turn that overlaps a title call of the same conversation makes no second
 * call. Returns the saved title, or null. A failure is logged, not thrown.
 */
async function saveConversationTitle(
  turn: TanstackWorkspaceChatInput,
): Promise<string | null> {
  if (titlesInFlight.has(turn.conversationId)) return null
  titlesInFlight.add(turn.conversationId)
  try {
    return await nameConversationIfUnnamed({
      conversationId: turn.conversationId,
      prompt: turn.prompt,
    })
  } catch (error) {
    log.error({
      step: "workspace-chat-title",
      message: `Naming the conversation failed: ${String(error)}`,
      stack: error instanceof Error ? error.stack : undefined,
      conversationId: turn.conversationId,
    })
    return null
  } finally {
    titlesInFlight.delete(turn.conversationId)
  }
}

/**
 * Schedule the sweep that stops a sandbox once it has been idle. The
 * scheduler sits next to its workflow, which connects to OpenWorkflow on
 * import, so it is loaded only when a sandbox is used.
 */
async function scheduleIdleStop(orgId: string, usedAt: Date): Promise<void> {
  try {
    const { scheduleIdleSandboxStop } =
      await import("../../openworkflow/workflows/conversation-sandbox-sweep.js")
    await scheduleIdleSandboxStop(orgId, usedAt)
  } catch (error) {
    // The worker-start backstop restarts a lost sweep.
    log.error({
      step: "conversation-sandbox-sweep-schedule",
      message: `Scheduling the sandbox sweep failed: ${String(error)}`,
      orgId,
    })
  }
}

/**
 * Ask the worker to build (or refresh) the Workspace base, without waiting:
 * this start goes ahead as it is. Loaded lazily like the sweep scheduler.
 */
async function requestBaseBuild(
  orgId: string,
  workspaceId: string,
): Promise<void> {
  try {
    const { requestWorkspaceSandboxBase } =
      await import("../../openworkflow/workflows/workspace-sandbox-base.js")
    await requestWorkspaceSandboxBase(orgId, workspaceId)
  } catch (error) {
    // The next new conversation asks again.
    log.error({
      step: "workspace-base-request",
      message: `Requesting the Workspace base build failed: ${String(error)}`,
      orgId,
      workspaceId,
    })
  }
}

function sandboxEnsureContext(
  input: TanstackWorkspaceChatInput,
  built: Extract<
    Awaited<ReturnType<typeof buildWorkspaceChatSandbox>>,
    { ok: true }
  >,
  abortController: AbortController,
) {
  return {
    threadId: input.conversationId,
    runId: input.runId ?? `prepare-${input.conversationId}`,
    store: built.instances,
    locks: built.workspaceLock.locks(abortController),
    signal: abortController.signal,
    // Match the optional fields emitted by native withSandbox's tenantFrom.
    tenant: { userId: undefined, orgId: input.orgId },
    adapterName: "opencode",
  }
}

/**
 * Prepare the conversation's sandbox. `existingOnly` attaches to a sandbox
 * that already exists (Files reads) and never creates one; otherwise the
 * sandbox is created if needed and moved to the Workspace's current commit.
 * `effectiveRevision` is set when the move conflicted and the sandbox stayed
 * on its previous commit.
 */
export async function warmTanstackWorkspaceChat(
  input: TanstackWorkspaceChatInput,
  options?: {
    existingOnly?: boolean
    transcriptLocked?: boolean
  },
): Promise<
  | { ok: true; handle: SandboxHandle; effectiveRevision?: WorkspaceRevision }
  | { ok: false; status: 400 | 409 | 429 | 503; error: string }
> {
  if (!options?.existingOnly && !options?.transcriptLocked) {
    return postgresSandboxLocks(
      input.orgId,
      abortControllerFrom(input.abortSignal),
    ).withLock(`chat-thread:${input.conversationId}`, () =>
      warmTanstackWorkspaceChat(input, { ...options, transcriptLocked: true }),
    )
  }
  enterSandboxLifecycleContext(input.conversationId)
  const prepareStarted = Date.now()
  // Attaching (Files reads) runs no Git command that needs a token.
  const cloneLabel = options?.existingOnly ? undefined : `clone:${randomUUID()}`
  const built = await buildWorkspaceChatSandbox(input, cloneLabel)
  if (!built.ok) return built
  const abortController = abortControllerFrom(input.abortSignal)
  try {
    const ctx = sandboxEnsureContext(input, built, abortController)
    const ready = options?.existingOnly
      ? await built.definition.ensureExisting(ctx)
      : await built.definition.ensure(ctx)
    if (!ready) return { ok: false, status: 409, error: "missing_sandbox" }
    let effectiveRevision: WorkspaceRevision | undefined
    if (!options?.existingOnly) {
      const updated = await updateConversationSandboxRevision({
        handle: ready,
        orgId: input.orgId,
        sandboxKey: built.definition.key(ctx),
        desired: built.revision,
        signal: abortController.signal,
      })
      effectiveRevision = updated.effective
    }
    log.info({
      step: "workspace-chat-timing",
      phase: "prepare",
      message: `workspace chat timing prepare ${Date.now() - prepareStarted}ms`,
      ms: Date.now() - prepareStarted,
      conversationId: input.conversationId,
    })
    return {
      ok: true,
      handle: ready,
      ...(effectiveRevision ? { effectiveRevision } : {}),
    }
  } catch (error) {
    if (error instanceof SandboxInstanceOwnershipConflict)
      return { ok: false, status: 409, error: error.message }
    if (error instanceof SandboxCapacityError)
      return { ok: false, status: 429, error: error.message }
    getLogger().error(
      error instanceof Error ? error : new Error(String(error)),
      { step: "workspace-chat-prepare-ensure" },
    )
    return { ok: false, status: 503, error: "workspace chat prepare failed" }
  } finally {
    // The prepare's credentials end with it, while the conversation lock is
    // still held. A turn gets its own.
    await built.release()
    // Opening or reading a conversation counts as use; also covers a start
    // that failed after its sandbox began running.
    if (built.isolation !== "unsandboxed")
      await scheduleIdleStop(input.orgId, new Date())
  }
}

/**
 * End a turn whose chat did not reach its end hooks: release the
 * conversation, then revoke the turn's GitHub tokens. A turn that the signal
 * aborted is recorded as aborted, even when it also threw. The revoke runs
 * even when the release throws, and the first error is kept.
 */
export async function endWorkspaceChatTurn(input: {
  turn: {
    abortRun: () => Promise<void>
    failRun: (e: unknown) => Promise<void>
  }
  aborted: boolean
  failure?: { error: unknown }
  revoke: () => Promise<void>
}): Promise<void> {
  let first: { error: unknown } | undefined
  try {
    await (input.aborted || !input.failure
      ? input.turn.abortRun()
      : input.turn.failRun(input.failure.error))
  } catch (error) {
    first = { error }
  }
  try {
    await input.revoke()
  } catch (error) {
    first ??= { error }
  }
  if (first) throw first.error
}

/**
 * The middleware that store the thread, end the turn's rules in a nitro
 * session vault, hold the conversation lock, and revoke the turn's GitHub
 * tokens, in the order TanStack runs `onFinish`: the final thread is stored
 * before the lock is released (the lock comes after `withPersistence`). The
 * turn's rules end while the turn still holds the conversation, so that
 * they never remove the rules of the next turn. The lock is released before
 * the tokens are revoked, so a run capability can mint nothing after the
 * revoke. A mint already in flight is recorded for the sweep, and the route
 * does not return it.
 */
export function workspaceChatLockMiddleware<
  Persistence extends ChatMiddleware,
  Lock extends ChatMiddleware,
>(parts: {
  persistence: Persistence
  endRules: () => Promise<void>
  lock: Lock
  revokeGitTokens: () => Promise<void>
}): [Persistence, ChatMiddleware, Lock, ChatMiddleware] {
  return [
    parts.persistence,
    defineChatMiddleware({
      name: "workspace-chat-turn-rules",
      onFinish: parts.endRules,
      onError: parts.endRules,
      onAbort: parts.endRules,
    }),
    parts.lock,
    defineChatMiddleware({
      name: "workspace-chat-run-git-tokens",
      onFinish: parts.revokeGitTokens,
      onError: parts.revokeGitTokens,
      onAbort: parts.revokeGitTokens,
    }),
  ]
}

/**
 * Hold the conversation and store the question and the running run, then set
 * up the sandbox and start the chat. The first step is quick. The setup can
 * take a minute, and a chat that opens again meanwhile shows the turn.
 */
async function startWorkspaceChat(
  input: TanstackWorkspaceChatInput & { runId: string },
): Promise<
  | {
      ok: true
      stream: AsyncIterable<object>
      /**
       * End a turn whose chat did not reach its end hooks: release the
       * conversation, then revoke the turn's GitHub tokens.
       */
      abortRun: () => Promise<void>
      failRun: (error: unknown) => Promise<void>
    }
  | { ok: false; status: number; error: string }
> {
  const persistence = workspaceChatPersistence({
    threadId: input.conversationId,
  })
  const abortController = abortControllerFrom(input.abortSignal)
  let lockOwner: string | undefined
  const turn = await holdWorkspaceChatTurn({
    locks: postgresSandboxLocks(
      input.orgId,
      abortController,
      undefined,
      (acquired) => {
        if (acquired.key === `chat-thread:${input.conversationId}`)
          lockOwner = acquired.owner
      },
    ),
    stores: persistence.stores,
    threadId: input.conversationId,
    runId: input.runId,
    // An MCP call sends no history: this is only its question.
    messages: convertMessagesToModelMessages(
      messagesForOpenCodeChat(input.messages, input.prompt) as Array<
        ModelMessage | UIMessage
      >,
    ),
    onLost: () => {
      if (!abortController.signal.aborted)
        abortController.abort("Chat thread lock ownership lost")
    },
  })
  // Revoke this turn's GitHub tokens once, as soon as it ends. A failure is
  // left for the sandbox sweep and never fails the turn.
  let revokeTurnGitTokens = async () => {}
  // Nitro: the turn's rules leave the session vault before the turn
  // releases the conversation.
  let endTurnRules = async () => {}
  // The conversation is released first, so a run capability can mint
  // nothing after the revoke.
  const end = async (failure?: { error: unknown }) => {
    await endTurnRules()
    await endWorkspaceChatTurn({
      turn,
      aborted: abortController.signal.aborted,
      failure,
      revoke: () => revokeTurnGitTokens(),
    })
  }
  try {
    // One label per turn: the turn end revokes exactly its own token.
    const cloneLabel = `clone:${input.runId}`
    const built = await buildWorkspaceChatSandbox(input, cloneLabel)
    if (!built.ok) {
      await turn.failRun(new Error(built.error))
      return built
    }
    // The agent can reach GitHub as soon as it starts, so a turn mints its
    // token now, in parallel with the sandbox setup, and OpenCode starts
    // only after the rules are in the vault (\`workspace-chat-permissions\`).
    built.vault?.github().catch(() => undefined)
    let revoked: Promise<void> | undefined
    revokeTurnGitTokens = () => {
      revoked ??= built.release()
      return revoked
    }
    endTurnRules = built.endRules
    // Read in parallel with the sandbox setup; the agent gets it as a system
    // prompt. A failed read only leaves the orientation out.
    const orientation = loadWorkspaceChatOrientation({
      orgId: input.orgId,
      workspaceId: input.workspaceId,
      rootPath: workspaceRootPath(built.revision),
    }).catch((error: unknown) => {
      log.warn({
        step: "workspace-chat-orientation",
        message: `The Workspace orientation read failed: ${String(error)}`,
        conversationId: input.conversationId,
      })
      return undefined
    })
    let orientationPrompt: string | undefined
    let activeSandbox: SandboxHandle | undefined
    const runtime = workspaceChatRuntimeConfig({
      writeStatus: input.writeStatus,
      getCurrentBranch: async () => {
        if (!activeSandbox) throw new Error("Chat sandbox is not ready")
        const current = await activeSandbox.process.exec(
          `${SANDBOX_GIT_GUARD}git branch --show-current`,
        )
        if (current.exitCode !== 0)
          throw new Error("Chat working branch is unavailable")
        return current.stdout.trim()
      },
      defaultBranch: input.defaultBranch,
      // Docker and AgentCore: all egress goes through Agent Vault.
      openNetwork: built.isolation !== "unsandboxed",
    })
    const { session, callbackHost, definition } = built
    // OpenCode treats `--port=0` as 4096, so overlapping unsandboxed sends must
    // claim distinct loopback ports before serve starts.
    let opencodeListen: { port: number; hostname?: "127.0.0.1" } = {
      port: WORKSPACE_CHAT_OPENCODE_PORT,
    }
    if (built.isolation === "unsandboxed") {
      opencodeListen = {
        hostname: "127.0.0.1",
        port: await new Promise<number>((resolve, reject) => {
          const server = createServer()
          server.once("error", reject)
          server.listen(0, "127.0.0.1", () => {
            const address = server.address()
            if (!address || typeof address === "string") {
              server.close()
              reject(new Error("Unsandboxed OpenCode listen port missing"))
              return
            }
            const allocated = address.port
            server.close((error) =>
              error ? reject(error) : resolve(allocated),
            )
          })
        }),
      }
    }
    let revisionConflict: WorkspaceRevision | undefined
    /** The revision setup and the turn-start snapshot (`workspace-chat-revision`). */
    let turnSetup: Promise<void> | undefined
    const chatStarted = Date.now()
    // The files this turn changed: a snapshot of the work tree when the turn
    // starts and when it ends. Runs before the conversation lock is released,
    // so a Files read that waits for the lock sees the stored result. A
    // failure is logged and does not fail the turn.
    let turnStart:
      | { handle: JobSandboxHandle; key: string; snapshot: TurnSnapshot }
      | undefined
    const recordTurnChanges = async (ctx: {
      runId: string
      messages: ReadonlyArray<{ role: string }>
    }) => {
      // A turn that ends before its prompt: no git command of the setup runs
      // after the conversation lock is released.
      await turnSetup?.catch(() => undefined)
      const start = turnStart
      turnStart = undefined
      if (!start) return
      try {
        const end = await withTurnSnapshotTimeout(
          snapshotConversationTurn(start.handle, start.key, "end"),
        )
        const files = await withTurnSnapshotTimeout(
          conversationTurnFiles(start.handle, start.snapshot, end),
        )
        if (files.length > 0)
          await saveConversationTurnChanges({
            orgId: input.orgId,
            conversationId: input.conversationId,
            changes: {
              runId: ctx.runId,
              turn: ctx.messages.filter((message) => message.role === "user")
                .length,
              startTree: start.snapshot.tree,
              endTree: end.tree,
              finishedAt: Date.now(),
              files,
            },
          })
        await withTurnSnapshotTimeout(
          pruneConversationTurnSnapshots(start.handle, KEPT_TURN_SNAPSHOTS),
        )
      } catch (error) {
        log.warn({
          step: "workspace-chat-turn-changes",
          message: `Recording the files the turn changed failed: ${String(error)}`,
          conversationId: input.conversationId,
        })
      }
    }
    // The idle clock starts when the turn ends. Runs before the conversation
    // lock is released, so the sweep never sees a free lock with a stale time.
    // The sweep it schedules is due exactly 5 minutes after this use.
    const markSandboxUsed = async (ctx: { runId: string }) => {
      const usedAt = new Date()
      try {
        await heartbeatSandboxInstance(
          definition.key({
            threadId: input.conversationId,
            runId: ctx.runId,
            tenant: { userId: undefined, orgId: input.orgId },
          }),
          usedAt,
          input.orgId,
        )
      } catch (error) {
        log.warn({
          step: "workspace-chat-sandbox-used",
          message: `Recording the sandbox's last use failed: ${String(error)}`,
          conversationId: input.conversationId,
        })
      }
      if (built.isolation !== "unsandboxed")
        await scheduleIdleStop(input.orgId, usedAt)
    }
    const stream = await chat({
      adapter: withAnswerRequired(
        withOrderedTranscript(
          opencodeText(built.contract.opencodeModel, {
            ...opencodeListen,
            // The prompt waits for the revision setup and the turn-start
            // snapshot, which run while OpenCode starts. The orientation (it
            // changes only with the revision, so the prompt cache keeps it) and
            // a revision conflict follow the other system prompts.
            beforePrompt: async () => {
              await turnSetup
              await built.endSetup()
              return {
                systemPrompts: [
                  ...(orientationPrompt ? [orientationPrompt] : []),
                  ...(revisionConflict
                    ? [
                        JSON.stringify({
                          type: "workspace_revision_conflict",
                          effectiveSha: revisionConflict.sha,
                          desiredSha: built.revision.sha,
                          instructions:
                            "Keep the current branch. Publishing is blocked until it is rebased onto desiredSha. Inspect Git status and saved stashes before repairing. An interrupted update is recorded at .git/ctxpipe-revision-transition; after recovering its saved edits and resolving the rebase, remove that marker so the next turn can move to the new commit. Never discard saved edits without the user's request.",
                        }),
                      ]
                    : []),
                ],
              }
            },
            permissionMode: runtime.permissionMode,
            onPermissionRequest: runtime.onPermissionRequest,
          }),
        ),
      ),
      threadId: input.conversationId,
      runId: input.runId,
      context: {
        orgId: input.orgId,
        orgSlug: session.orgSlug,
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
      },
      messages: turn.messages,
      abortController,
      tools: workspaceChatEngineTools({
        conversationId: input.conversationId,
        orgId: input.orgId,
        orgSlug: session.orgSlug,
        workspaceId: input.workspaceId,
        sandbox: () => activeSandbox,
      }),
      middleware: [
        workspaceChatOtelMiddleware(),
        defineChatMiddleware({
          name: "workspace-chat-sandbox-used",
          onFinish: markSandboxUsed,
          onError: markSandboxUsed,
          onAbort: markSandboxUsed,
        }),
        defineChatMiddleware({
          name: "workspace-chat-turn-changes-end",
          onFinish: recordTurnChanges,
          onError: recordTurnChanges,
          onAbort: recordTurnChanges,
        }),
        ...workspaceChatLockMiddleware({
          persistence: withPersistence(persistence, {
            snapshotStreaming: true,
          }),
          endRules: () => endTurnRules(),
          lock: turn.middleware,
          revokeGitTokens: () => revokeTurnGitTokens(),
        }),
        withSandbox(definition, {
          instances: built.instances,
          locks: built.workspaceLock.locks(abortController),
        }),
        workspaceChatCallbackMiddleware(callbackHost, built.vault),
        defineChatMiddleware({
          name: "workspace-chat-permissions",
          requires: [SandboxCapability],
          async setup(ctx) {
            return timeSandboxLifecycle("permissions-setup", async () => {
              activeSandbox = getSandbox(ctx)
              abortController.signal.throwIfAborted()
              if (!lockOwner)
                throw new Error("Conversation lock ownership is unavailable")
              const authority = {
                expectedOwner: lockOwner,
                authSecret: process.env.AUTH_SECRET?.trim() ?? "",
                orgId: input.orgId,
                orgSlug: session.orgSlug,
                conversationId: input.conversationId,
                revision: built.revision,
              }
              const mint = (purpose: WorkspaceChatRunCapabilityPurpose) =>
                mintWorkspaceChatRunCapability({
                  ...authority,
                  runId: input.runId,
                  purpose,
                })
              // A turn starts with no agent process of an earlier turn: such a
              // process would get this turn's capability, rules or session.
              // On a new session this also ends an OpenCode warm-up that still
              // runs: the turn's OpenCode starts with the files that the
              // warm-up already read, and does not wait for the rest.
              if (built.isolation !== "unsandboxed")
                await Promise.all([
                  built.stopEarlierProcesses(activeSandbox),
                  built.vault?.github(),
                ])
              // The conversation lock is held and OpenCode has not started.
              // Its subprocesses inherit these values (none on Docker or
              // AgentCore).
              await activeSandbox.env.set(
                await workspaceChatRunCapabilities(
                  built.vault,
                  session.proxyUrl,
                  mint,
                ),
              )
              abortController.signal.throwIfAborted()
            })
          },
        }),
        defineChatMiddleware({
          name: "workspace-chat-revision",
          requires: [SandboxCapability],
          // After the stop of earlier processes. The revision setup and the
          // turn-start snapshot run while the adapter starts OpenCode; the
          // prompt waits for them (`beforePrompt`, CTX-1322).
          setup(ctx) {
            turnSetup = (async () => {
              await timeSandboxLifecycle("revision-setup", async () => {
                const handle = getSandbox(ctx)
                const updated = await updateConversationSandboxRevision({
                  handle,
                  orgId: input.orgId,
                  sandboxKey: definition.key({
                    threadId: input.conversationId,
                    runId: ctx.runId,
                    tenant: { userId: undefined, orgId: input.orgId },
                  }),
                  desired: built.revision,
                  signal: abortController.signal,
                })
                if (updated.conflict) revisionConflict = updated.effective
                else
                  await checkoutSessionBranch({
                    handle,
                    orgId: input.orgId,
                    conversationId: input.conversationId,
                    desired: built.revision,
                  })
                orientationPrompt = await orientation
              })
              const handle = adaptTanstackHandle(getSandbox(ctx))
              const key = turnSnapshotKey(ctx.runId, Date.now())
              try {
                turnStart = {
                  handle,
                  key,
                  snapshot: await withTurnSnapshotTimeout(
                    snapshotConversationTurn(handle, key, "start"),
                  ),
                }
              } catch (error) {
                log.warn({
                  step: "workspace-chat-turn-changes",
                  message: `The turn start snapshot failed: ${String(error)}`,
                  conversationId: input.conversationId,
                })
              }
            })()
            // The prompt or the turn end reads the result.
            turnSetup.catch(() => undefined)
          },
          onConfig(_ctx, config) {
            const rootPath = workspaceRootPath(built.revision)
            // The docs block never changes, so it comes first and the prompt
            // cache keeps it. The push refuses a change outside the root
            // folder; the root block tells the agent first. The orientation
            // and a revision conflict come after them (`beforePrompt`).
            const prompts = [
              JSON.stringify({
                type: "ctxpipe_docs",
                instructions: `For a question about ctxpipe itself (Workspaces, sources, upgrades, MCP setup, self-hosting), read ${DOCS_URL}/llms.txt, then the page that matches. Answer from that page, and give its URL without the .mdx ending. Do not answer such a question from the Workspace knowledge: it is about this organization, not about ctxpipe. If you cannot read the docs, give the user ${DOCS_URL}.`,
              }),
              ...(rootPath
                ? [
                    JSON.stringify({
                      type: "workspace_root_folder",
                      rootPath,
                      instructions: `The Workspace is the folder ${rootPath}/ of this repository. Read and change files only below it. Do not change, add, or delete a file outside it: ctxpipe refuses to push such a commit.`,
                    }),
                  ]
                : []),
            ]
            // TanStack calls onConfig at the start and again before each model
            // call: add each prompt once.
            const missing = prompts.filter(
              (prompt) => !config.systemPrompts.includes(prompt),
            )
            return missing.length
              ? { systemPrompts: [...config.systemPrompts, ...missing] }
              : undefined
          },
        }),
        openCodeTrailingUserMiddleware(input.prompt),
      ],
    })
    log.info({
      step: "workspace-chat-timing",
      phase: "chat-create",
      message: `workspace chat timing chat-create ${Date.now() - chatStarted}ms`,
      ms: Date.now() - chatStarted,
      attached: workspaceChatDockerOwnership.ensures,
      conversationId: input.conversationId,
    })
    return {
      ok: true,
      stream,
      abortRun: () => end(),
      failRun: (error) => end({ error }),
    }
  } catch (error) {
    await end({ error })
    throw error
  }
}

/**
 * The run capabilities a sandbox gets as environment variables. A Docker or
 * AgentCore sandbox gets none: the run's vault holds the model capability,
 * and Agent Vault adds it to model proxy calls (the OpenCode config sends a
 * placeholder). Only an unsandboxed run gets the capability itself.
 */
export async function workspaceChatRunCapabilities(
  vault: Pick<RunVault, "addRules"> | undefined,
  proxyUrl: string,
  mint: (purpose: WorkspaceChatRunCapabilityPurpose) => Promise<string>,
): Promise<Record<string, string>> {
  const model = await mint("workspace-chat-model")
  if (!vault) return { CTXPIPE_OPENCODE_RUN_TOKEN: model }
  await vault.addRules(modelProxyCredentialRules(proxyUrl, model))
  return {}
}

async function resolveWorkspaceChatSession(
  input: TanstackWorkspaceChatInput,
  isolation: SandboxProviderName,
  callbackHost?: string,
): Promise<
  | { ok: true; proxyUrl: string; orgSlug: string }
  | { ok: false; status: 503; error: string }
> {
  const authSecret = process.env.AUTH_SECRET?.trim() ?? ""
  if (authSecret.length < 32) {
    return {
      ok: false,
      status: 503,
      error: "Workspace chat needs AUTH_SECRET to mint a completions token.",
    }
  }
  const orgSlug = await resolveWorkspaceChatOrgSlug(input)
  if (!orgSlug) {
    return {
      ok: false,
      status: 503,
      error: "Workspace chat needs an organization slug.",
    }
  }
  return {
    ok: true,
    orgSlug,
    proxyUrl: workspaceChatCompletionsBaseUrl({
      isolation,
      orgSlug,
      port: Number(process.env.PORT) || 3000,
      ...(callbackHost ? { callbackHost } : {}),
    }),
  }
}

async function resolveWorkspaceChatOrgSlug(
  input: TanstackWorkspaceChatInput,
): Promise<string | null> {
  const fromInput = input.orgSlug?.trim()
  if (fromInput) return fromInput
  const [row] = await getSystemDb()
    .select({ slug: organizations.slug })
    .from(organizations)
    .where(eq(organizations.id, input.orgId))
    .limit(1)
  return row?.slug ?? null
}

/**
 * `cloneLabel` names this call's GitHub token: in a Docker run's vault, or a
 * local run's clone token (`release` ends it; the sweep ends what a crash
 * left). Without it the sandbox gets no credential: it is only attached to.
 */
async function buildWorkspaceChatSandbox(
  input: TanstackWorkspaceChatInput,
  cloneLabel?: string,
) {
  const desiredUrl = input.desiredUrl?.trim() ?? ""
  if (!desiredUrl) {
    return {
      ok: false as const,
      status: 400 as const,
      error: "workspace_required",
    }
  }
  let selectedProvider: SandboxProviderName
  try {
    selectedProvider = await discoverSandboxProvider()
  } catch (error) {
    return {
      ok: false as const,
      status: 503 as const,
      error: error instanceof Error ? error.message : String(error),
    }
  }
  const contract = workspaceChatOpenCodeContract(process.env)
  if (!contract.ok) {
    return {
      ok: false as const,
      status: contract.status,
      error: contract.error,
    }
  }
  const revision = workspaceRevisionSchema.safeParse({
    workspaceId: input.workspaceId,
    remote: { url: desiredUrl, connectionId: input.githubConnectionId ?? null },
    sha: input.desiredSha,
    generation: input.desiredGeneration ?? 1,
    defaultBranch: input.defaultBranch ?? "main",
    ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
    access: "read",
    ...(input.rootPath ? { rootPath: input.rootPath } : {}),
  })
  if (!revision.success) {
    return {
      ok: false as const,
      status: 409 as const,
      error: input.baseBranch
        ? "base_branch_missing"
        : "Workspace chat needs a stored desired SHA",
    }
  }
  const agentPassword = turnAgentPassword()
  let callbackHost: string | undefined
  try {
    callbackHost = await sandboxCallbackHost()
  } catch (error) {
    return {
      ok: false as const,
      status: 503 as const,
      error: error instanceof Error ? error.message : String(error),
    }
  }
  // On hosted, a sandbox reaches only the hosts of its vault's rules (ADR-049
  // amendment): GitHub needs a connection that mints the token. On
  // self-host, the vault gets a rule for the repository of a Workspace with
  // no connection (`nitroTurnVault`).
  const hosted = isHostedProvider(selectedProvider)
  if (
    hosted &&
    !isSelfHost(process.env) &&
    (!githubRepoFullNameFromWorkspaceUrl(desiredUrl) ||
      !input.githubConnectionId)
  )
    return {
      ok: false as const,
      status: 503 as const,
      error:
        "Hosted sandboxes need a GitHub Workspace repository with a GitHub connection: their proxy reaches only GitHub, the model proxy and the tool bridge",
    }
  // An AgentCore or nitro session reaches the backend only by its private
  // name.
  if (hosted && !callbackHost)
    return {
      ok: false as const,
      status: 503 as const,
      error:
        "Hosted sandboxes need SANDBOX_CALLBACK_HOST: the backend's name on the private network",
    }
  const session = await resolveWorkspaceChatSession(
    input,
    selectedProvider,
    callbackHost,
  )
  if (!session.ok) return session
  // `image` is part of the sandbox key, and Docker bases are built on it.
  let image = "local-process"
  if (hosted) {
    // One fixed value: a new image never orphans a conversation, which
    // starts again from git anyway.
    image = `${selectedProvider}-agent`
  } else if (selectedProvider !== "unsandboxed") {
    try {
      // The chat image's id, so a new image gives new sandboxes.
      image = await sandboxAgentImage()
    } catch (error) {
      getLogger().error(
        error instanceof Error ? error : new Error(String(error)),
        { step: "workspace-chat-docker-image" },
      )
      return {
        ok: false as const,
        status: 503 as const,
        error: "Workspace chat requires the initialized chat sandbox image.",
      }
    }
  }
  // A new Docker sandbox starts from the Workspace base, chosen at create
  // (under the Workspace lock); an existing one is resumed whatever it
  // started from.
  const baseImage = async (): Promise<string | undefined> => {
    if (selectedProvider !== "docker") return undefined
    const choice = await baseForNewSandbox({
      orgId: input.orgId,
      workspaceId: input.workspaceId,
      agent: { provider: selectedProvider, image },
      revision: revision.data,
    })
    if (choice.requestBuild)
      void requestBaseBuild(input.orgId, input.workspaceId)
    return choice.ref
  }
  const repoFullName = githubRepoFullNameFromWorkspaceUrl(desiredUrl)
  // Docker: the run's vault holds the GitHub token and Agent Vault adds it.
  // A Files read (no label) runs no network command and gets no vault.
  // Nitro: the turn's rules go into the session vault of its task.
  const nitro = selectedProvider === "nitro" ? await nitroRuntime() : undefined
  const nitroTurn =
    nitro && cloneLabel
      ? nitroTurnVault({
          orgId: input.orgId,
          conversationId: input.conversationId,
          label: cloneLabel,
          revision: revision.data,
          access: nitro.vaultAccess,
        })
      : undefined
  let vault: DockerRunVault | undefined
  if (
    (selectedProvider === "docker" || selectedProvider === "agentcore") &&
    cloneLabel
  ) {
    try {
      vault = await openDockerRunVault({
        orgId: input.orgId,
        conversationId: input.conversationId,
        label: cloneLabel,
        revision: revision.data,
        // The GitHub token is minted before the first command that reaches
        // GitHub (`withGithubBeforeNetworkGit`); a turn starts it at once.
        github: "lazy",
        // Hosted: the proxy forwards only its rules. Passthrough could reach
        // private VPC addresses and the Fargate task metadata endpoint.
        ...(selectedProvider === "agentcore"
          ? { unmatchedHosts: "deny" as const }
          : {}),
      })
    } catch (error) {
      if (!(error instanceof AgentVaultUnavailableError)) throw error
      getLogger().error(error, { step: "workspace-chat-agent-vault" })
      return {
        ok: false as const,
        status: 503 as const,
        error: `Workspace chat is unavailable: ${error.message}`,
      }
    }
  }
  // Docker, AgentCore and nitro sandboxes never hold the token: Agent Vault
  // adds it.
  const cloneToken =
    selectedProvider !== "unsandboxed"
      ? ""
      : input.cloneToken
        ? input.cloneToken
        : cloneLabel && repoFullName
          ? ((await recordedRunGitToken({
              orgId: input.orgId,
              conversationId: input.conversationId,
              label: cloneLabel,
              mint: () =>
                getRepoReadCloneToken(
                  input.orgId,
                  parseEnv(process.env as Record<string, string | undefined>),
                  {
                    githubConnectionId: input.githubConnectionId ?? undefined,
                    repoFullName,
                    fresh: true,
                  },
                ),
            })) ?? "")
          : ""
  const workspace = conversationSandboxWorkspace({
    isolation: selectedProvider,
    input,
    cloneToken,
    desiredUrl,
    proxyUrl: session.proxyUrl,
    modelBase: contract.modelBase,
    proxyEnv: vault?.env,
  })
  // One start: the Workspace lock ends when its sandbox is created.
  const workspaceLock = workspaceLockUntilCreated(
    input.orgId,
    input.workspaceId,
  )
  const pool = {
    orgId: input.orgId,
    workspaceId: input.workspaceId,
    revision: revision.data,
  }
  const stockProvider = nitro
    ? nitroConversationProvider({
        sessions: nitro.chatProvider,
        root: nitro.channel.handle,
        agentPassword,
        ...(nitroTurn ? { vault: nitroTurn } : {}),
      })
    : conversationSandboxProvider(
        selectedProvider,
        agentPassword,
        baseImage,
        vault?.caPem,
        pool,
      )
  /** The rules of this call: in its run vault, or in the session vault. */
  const turnVault = vault ?? nitroTurn
  const provider = turnVault
    ? withGithubBeforeNetworkGit(stockProvider, turnVault.github)
    : stockProvider
  return {
    ok: true as const,
    isolation: selectedProvider,
    vault: turnVault,
    /**
     * Stops each process of an earlier turn, and each one that the setup of
     * this turn left; it throws when one is left.
     */
    stopEarlierProcesses: (handle: SandboxHandle) =>
      nitro
        ? stopNodeProcessesAsRoot(nitro.channel.handle(handle.id))
        : stopEarlierTurnProcesses(handle),
    /** Nitro: remove the rules that only the setup needs. */
    endSetup: async () => {
      await nitroTurn?.endSetup()
    },
    /**
     * Nitro: remove this call's rules from the session vault. Call it while
     * the call holds the conversation, so that it never removes the rules of
     * the next turn. Never throws.
     */
    endRules: async () => {
      await nitroTurn?.endRules()
    },
    /**
     * End this call's credentials: a Docker vault (its session stops, then
     * its GitHub token is revoked), the rules of a nitro call and its GitHub
     * token, or a local run's clone token. Never throws.
     */
    release: async () => {
      if (turnVault) return turnVault.close()
      if (selectedProvider === "unsandboxed" && cloneLabel)
        await revokeRunGitTokens({
          orgId: input.orgId,
          conversationId: input.conversationId,
          prefixes: [`${cloneLabel}:`],
        })
    },
    workspaceLock,
    definition: conversationSandboxDefinition({
      provider: workspaceLock.provider(
        selectedProvider === "unsandboxed"
          ? provider
          : withConversationSandboxSlots(provider, {
              orgId: input.orgId,
              workspaceId: input.workspaceId,
              conversationId: input.conversationId,
              provider: selectedProvider,
              image,
              revision: revision.data,
            }),
      ),
      workspace,
      image,
      revision: revision.data,
      conversationId: input.conversationId,
      // AgentCore: chat use (a prepare or a turn) keeps a warm session ready
      // for the Workspace's next new conversation (ADR-061 decision 18). A
      // Files read (no label) fills nothing.
      ...(selectedProvider === "agentcore" && cloneLabel
        ? {
            onEnsured: () =>
              requestChatSandboxPoolFill({
                ...pool,
                provider: (caPem) =>
                  withProxyCa(configuredAgentCoreProvider(), caPem),
                openVault: (runKey) =>
                  openDockerRunVault({
                    orgId: input.orgId,
                    conversationId: runKey,
                    label: "pool",
                    revision: revision.data,
                    unmatchedHosts: "deny",
                    workspaceRepositoryOnly: true,
                  }),
              }),
          }
        : {}),
    }),
    contract,
    session,
    callbackHost,
    revision: revision.data,
    instances: postgresSandboxInstanceStore({
      orgId: input.orgId,
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      revision: revision.data,
      image,
      provider:
        selectedProvider === "unsandboxed" ? "local-process" : selectedProvider,
    }),
  }
}

/** Exported for the contract tests of the hosted providers, which run this setup in the chat image. */
export function conversationSandboxWorkspace(input: {
  isolation: SandboxProviderName
  input: TanstackWorkspaceChatInput
  cloneToken: string
  desiredUrl: string
  proxyUrl: string
  modelBase: string
  /** Docker: the run's proxy session and CA trust. */
  proxyEnv?: Record<string, string>
}) {
  const { input: chatInput } = input
  const cloneBranch =
    chatInput.baseBranch || chatInput.defaultBranch?.trim() || "main"
  const opencodeHome = writeWorkspaceChatOpenCodeConfig({
    conversationId: chatInput.conversationId,
    modelBase: input.modelBase,
    isolation: input.isolation,
  })
  const { cloneToken } = input
  const secrets = createSecrets({
    CTXPIPE_MODEL_PROXY_URL: input.proxyUrl,
    [WORKSPACE_CHAT_CLONE_URL_SECRET]: originUrlWithoutCredentials(
      input.desiredUrl,
    ),
    [WORKSPACE_CHAT_CLONE_BRANCH_SECRET]: cloneBranch,
    [WORKSPACE_CHAT_CLONE_SHA_SECRET]: chatInput.desiredSha?.trim() ?? "",
    [WORKSPACE_CHAT_OPENCODE_JSON_SECRET]: opencodeHome.configJson,
    ...(chatInput.lastBranch?.startsWith("ctxpipe/chat/")
      ? { [WORKSPACE_CHAT_SESSION_BRANCH_SECRET]: chatInput.lastBranch }
      : {}),
    ...opencodeHome.homeEnv,
    ...(input.isolation !== "unsandboxed"
      ? {
          ...input.proxyEnv,
          // `gh` sends no request without a token; Agent Vault replaces the header.
          GH_TOKEN: WORKSPACE_CHAT_CREDENTIAL_PLACEHOLDER,
        }
      : { [WORKSPACE_CHAT_CLONE_TOKEN_SECRET]: cloneToken }),
  })
  const setup = [
    ...(input.isolation !== "unsandboxed"
      ? WORKSPACE_CHAT_DOCKER_SETUP
      : WORKSPACE_CHAT_SANDBOX_SETUP),
    ...WORKSPACE_CHAT_THREAD_SETUP,
    // Hosted: the size cap of the sandbox disk runs last, after the fetches
    // and checkouts.
    ...(isHostedProvider(input.isolation) ? [hostedSizeCapCommand()] : []),
  ]
  const setupNames = [
    "setup-opencode",
    "setup-git-exclude",
    "setup-checkout",
    "setup-opencode-json",
    "setup-size-cap",
  ]
  const steps = setup.map((command, index) =>
    wrapSandboxSetupCommand(setupNames[index] ?? `setup-${index}`, command),
  )
  return defineWorkspace({
    source: gitSource({
      url: originUrlWithoutCredentials(input.desiredUrl),
      ref: cloneBranch,
      // Always present: the sandbox key covers whether auth exists, not the
      // token, and stock clone only authenticates when the token is non-empty.
      auth: { token: cloneToken },
    }),
    // Hosted: each command is a round trip (AgentCore: 150-800 ms; nitro:
    // through the channel). The setup steps run as one command. A chat
    // installs no packages, so a fixed package manager stops the four
    // lock-file probes.
    ...(isHostedProvider(input.isolation)
      ? {
          packageManager: "npm" as const,
          setup: [steps.map((step) => `{\n${step}\n}`).join(" &&\n")],
        }
      : { setup: steps }),
    secrets,
  })
}

export async function conversationHasStoredTurns(
  conversationId: string,
): Promise<boolean> {
  const persisted =
    await workspaceChatPersistence().stores.messages.loadThread(conversationId)
  if (persisted.length > 0) return true
  const turns = await loadConversationTurns(conversationId)
  return turns.length > 0
}
