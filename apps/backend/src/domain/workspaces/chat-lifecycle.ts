import { chatSandboxAllowsRemotePush } from "./chat-sandbox-policy.js"

/** A conversation sandbox stops (files kept) after this long unused. */
export const CHAT_SANDBOX_IDLE_STOP_MS = 5 * 60 * 1000
/** A conversation's saved sandbox state is deleted this long after its last use. */
export const CHAT_SANDBOX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/**
 * The sweep deletes a stopped Docker sandbox 29 days after its last use: one
 * day before the retention, so that self-host keeps its delete time.
 */
export const CHAT_SANDBOX_DELETE_AFTER_MS =
  CHAT_SANDBOX_RETENTION_MS - 24 * 60 * 60 * 1000
/** Conversation sandboxes one organization may run at once. */
export const ORG_RUNNING_SANDBOX_LIMIT = 50
/**
 * Ingest sandboxes one organization may run at once, inside its 50 slots, so
 * chat keeps 10 (ADR-052).
 */
export const ORG_INGEST_SANDBOX_LIMIT = 40
/**
 * The nitro agent tasks of the whole deploy that run at once: starting,
 * waiting for a session, and in use (ADR-082, decision 8). The account has
 * 16 vCPUs, and this keeps one m8g.xlarge free for the index runs.
 */
export const AGENT_TASK_LIMIT = 10
/** The agent tasks that ingest can use, so that chat keeps 2. */
export const INGEST_AGENT_TASK_LIMIT = 8
/**
 * The agent tasks that the chats of one organization can use, so that one
 * organization never takes each place of the deploy.
 */
export const ORG_CHAT_AGENT_TASK_LIMIT = 5
/** The deploy has no agent task for one more session of this kind now. */
export class AgentTaskLimitError extends Error {
  constructor() {
    super("The deploy already runs all its agent tasks")
    this.name = "AgentTaskLimitError"
  }
}
/** One ingest shard runs at most this long; the sweep then deletes its sandbox. */
export const INGEST_SHARD_LIMIT_MS = 60 * 60_000
/** When the sandbox of an ingest shard started, in milliseconds. */
export function ingestShardStartedAt(row: {
  createdAt?: Date
  lastHeartbeatAt: Date
}): number {
  return (row.createdAt ?? row.lastHeartbeatAt).getTime()
}
export const JOB_SANDBOX_IDLE_MS = 60 * 60 * 1000
const CHAT_HEARTBEAT_INTERVAL_MS = 60 * 1000
const CHAT_SESSION_BRANCH_PREFIX = "ctxpipe/chat"

export function chatSessionBranchName(
  conversationId: string,
  prNumber: number,
): string {
  return `${CHAT_SESSION_BRANCH_PREFIX}/${conversationId}/${prNumber}`
}

const SESSION_BRANCH = /^ctxpipe\/chat\/[A-Za-z0-9._/-]+$/

export function isChatSessionBranch(branch: string): boolean {
  return SESSION_BRANCH.test(branch) && !branch.includes("..")
}

function isConversationSessionBranch(
  conversationId: string,
  branch: string,
): boolean {
  return (
    isChatSessionBranch(branch) &&
    /^\d+$/.test(
      branch.slice(`${CHAT_SESSION_BRANCH_PREFIX}/${conversationId}/`.length),
    ) &&
    branch.startsWith(`${CHAT_SESSION_BRANCH_PREFIX}/${conversationId}/`)
  )
}

/**
 * The conversation's working branch: the recorded one (`lastBranch`), else
 * its first. A merged PR moves the conversation to the next one.
 */
export function conversationSessionBranch(
  conversationId: string,
  lastBranch?: string | null,
): string {
  return lastBranch && isConversationSessionBranch(conversationId, lastBranch)
    ? lastBranch
    : chatSessionBranchName(conversationId, 1)
}

/** The fresh branch after `branch`'s PR was merged. */
export function nextConversationSessionBranch(
  conversationId: string,
  branch: string,
): string {
  const current = conversationSessionBranch(conversationId, branch)
  const n = Number(current.slice(current.lastIndexOf("/") + 1))
  return chatSessionBranchName(conversationId, n + 1)
}

/** Why a captured sandbox may not publish to the Workspace's current repository. */
export type ChatPublishBlock =
  | "stale_url"
  | "stale_generation"
  | "stale_sha"
  | "stale_default_branch"
  | "not_allowed"

export function planChatPullRequest(input: {
  writeStatus: string
  readOnlyReason?: string | null
  explicitRequest: boolean
  host: "github" | "other"
  defaultBranch: string
  capturedDefaultBranch: string | null
  capturedGeneration: number | null
  desiredGeneration: number
  capturedUrl: string | null
  desiredUrl: string
  capturedSha: string | null
  desiredSha: string | null
}): { publish: true } | { publish: false; reason: ChatPublishBlock } {
  if (input.capturedUrl == null || input.capturedUrl !== input.desiredUrl) {
    return { publish: false, reason: "stale_url" }
  }
  if (
    input.capturedGeneration == null ||
    input.capturedGeneration !== input.desiredGeneration
  ) {
    return { publish: false, reason: "stale_generation" }
  }
  if (input.capturedSha == null || input.capturedSha !== input.desiredSha) {
    return { publish: false, reason: "stale_sha" }
  }
  if (
    input.capturedDefaultBranch == null ||
    input.capturedDefaultBranch !== input.defaultBranch
  ) {
    return { publish: false, reason: "stale_default_branch" }
  }
  if (
    !chatMayPublishPullRequest({
      writeStatus: input.writeStatus,
      readOnlyReason: input.readOnlyReason,
      explicitRequest: input.explicitRequest,
      host: input.host,
    })
  ) {
    return { publish: false, reason: "not_allowed" }
  }
  return { publish: true }
}

export function chatMayPublishPullRequest(input: {
  writeStatus: string
  readOnlyReason?: string | null
  explicitRequest: boolean
  host: "github" | "other"
}): boolean {
  if (!input.explicitRequest) return false
  if (input.host !== "github") return false
  return chatSandboxAllowsRemotePush(input.writeStatus, input.readOnlyReason)
}

export function shouldDestroyJobSandbox(input: {
  desiredUrlChanged: boolean
  runningOrQueued: boolean
  lastJobAt: Date | null
  now: Date
}): boolean {
  if (input.desiredUrlChanged) return true
  if (input.runningOrQueued) return false
  if (!input.lastJobAt) return true
  return input.now.getTime() - input.lastJobAt.getTime() >= JOB_SANDBOX_IDLE_MS
}

type QuietUpdateDecision =
  | { action: "reset_to_tip" }
  | { action: "rebase_onto_tip" }
  | { action: "stay_stale" }

export function treeDirtyFromPorcelain(stdout: string): boolean {
  return stdout.trim().length > 0
}

export function quietUpdateGitCommand(input: {
  action: QuietUpdateDecision["action"]
  desiredSha: string
}): string | null {
  if (input.action === "reset_to_tip") {
    return `git reset --hard ${input.desiredSha}`
  }
  if (input.action === "rebase_onto_tip") {
    return `git rebase ${input.desiredSha}`
  }
  return null
}

export async function applyQuietChatUpdate(input: {
  decision: QuietUpdateDecision
  desiredSha: string
  exec: (
    command: string,
    options?: { env?: Record<string, string> },
  ) => Promise<{ stdout: string; stderr: string; exitCode: number }>
}): Promise<{
  applied: boolean
  action: QuietUpdateDecision["action"]
}> {
  const command = quietUpdateGitCommand({
    action: input.decision.action,
    desiredSha: input.desiredSha,
  })
  if (!command) {
    return { applied: false, action: input.decision.action }
  }
  const result = await input.exec(command, { env: {} })
  if (result.exitCode !== 0 && input.decision.action === "rebase_onto_tip") {
    return { applied: false, action: "stay_stale" }
  }
  if (result.exitCode !== 0) {
    throw new Error(result.stderr || `Quiet update failed: ${command}`)
  }
  return { applied: true, action: input.decision.action }
}

export function quietUpdateChatBranch(input: {
  lastBranch: string | null
  defaultBranch: string
  lastBranchPublished: boolean
  treeDirty: boolean
  rebaseApplies: boolean
}): QuietUpdateDecision {
  const onDefault =
    !input.lastBranch || input.lastBranch === input.defaultBranch
  if (onDefault && !input.treeDirty) return { action: "reset_to_tip" }
  if (input.rebaseApplies) return { action: "rebase_onto_tip" }
  if (input.lastBranchPublished && !onDefault) return { action: "stay_stale" }
  return { action: "reset_to_tip" }
}

export function lastBranchExistsOnRemote(input: {
  lastBranch: string | null
  remoteBranches: Iterable<string>
}): boolean {
  if (!input.lastBranch) return false
  return [...input.remoteBranches].includes(input.lastBranch)
}

export function chatHeartbeatKeepsSandbox(input: {
  turnInProgress: boolean
}): boolean {
  return input.turnInProgress
}

export function shouldHeartbeatChatSandbox(input: {
  turnInProgress: boolean
  lastHeartbeatAt: Date | null
  now: Date
}): boolean {
  if (!chatHeartbeatKeepsSandbox({ turnInProgress: input.turnInProgress })) {
    return false
  }
  if (!input.lastHeartbeatAt) return true
  return (
    input.now.getTime() - input.lastHeartbeatAt.getTime() >=
    CHAT_HEARTBEAT_INTERVAL_MS
  )
}

/** Dirtiness never publishes. Only an explicit user/agent request does. */
export function promptRequestsChatPullRequest(prompt: string): boolean {
  return /\b(open|create|publish|update)\b.{0,40}\b(pr|pull request)\b/i.test(
    prompt,
  )
}

export function restoreBranchAfterIdle(input: {
  lastBranch: string | null
  lastBranchExistsOnRemote: boolean
  defaultBranch: string
}): string {
  if (input.lastBranch && input.lastBranchExistsOnRemote)
    return input.lastBranch
  return input.defaultBranch
}

export function mayForcePushBranch(
  branch: string,
  defaultBranch: string,
): boolean {
  return (
    branch !== defaultBranch &&
    branch.startsWith(`${CHAT_SESSION_BRANCH_PREFIX}/`)
  )
}

/**
 * The thread of one ingest shard. It keys the shard's sandbox, and it is also
 * the name of the shard's lock: a step holds it while it uses the sandbox,
 * and the org sweep never deletes a sandbox whose lock is held.
 */
export function ingestSandboxThreadId(runId: string, shard: number): string {
  return `ingest:${runId}:${shard}`
}
