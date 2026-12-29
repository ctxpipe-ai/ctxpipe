import type { ConversationPrState } from "@/features/chat/types"
import { ApiError } from "@/lib/api-result"

export function conversationAllowsEdits(
  writeStatus: string,
  conversationWritable?: boolean,
): boolean {
  return conversationWritable ?? writeStatus === "writable"
}

/** `ctxpipe/chat/<conversation>/<n>` shows as `chat/<n>`. */
export function conversationBranchShortName(branch: string): string {
  const session = /^ctxpipe\/chat\/[^/]+\/(\d+)$/.exec(branch)
  return session ? `chat/${session[1]}` : branch
}

export function conversationGithubTreeHref(
  workspaceRepositoryUrl: string,
  branch: string,
): string | null {
  try {
    const parsed = new URL(workspaceRepositoryUrl)
    if (parsed.hostname.toLowerCase() !== "github.com") return null
    const [owner, repoWithGit] = parsed.pathname
      .replace(/^\/+|\/+$/g, "")
      .split("/")
    const repo = repoWithGit?.replace(/\.git$/, "")
    if (!owner || !repo) return null
    return `https://github.com/${owner}/${repo}/tree/${branch}`
  } catch {
    return null
  }
}

type ConversationPublishStatus = {
  /** The session branch that the sandbox is on. */
  branch?: string
  dirty: boolean
  differsFromDefault: boolean
  unpushed: boolean
  /** The session branch is on GitHub. */
  published?: boolean
  /** Commits ahead of the default branch. */
  ahead?: number
  stale?: boolean
} | null

/**
 * Commit+Push publishes what the conversation branch on GitHub lacks: files
 * nobody committed yet and commits the agent made but did not push.
 */
export function conversationCommitPushEnabled(
  status: ConversationPublishStatus,
): boolean {
  if (!status || status.stale) return false
  return status.dirty || status.unpushed
}

/**
 * Create PR publishes commits: those on GitHub already, or ones Create PR
 * pushes first. Uncommitted files alone are Commit+Push's.
 */
export function conversationCreatePrEnabled(
  status: ConversationPublishStatus,
): boolean {
  if (!status || status.stale) return false
  return Boolean(status.published) || (status.ahead ?? 0) > 0
}

/**
 * The pull request button of the session branch, or null for no button. The
 * server refuses a second pull request from a merged branch, and the next
 * message continues on a new branch.
 */
export function conversationPullRequestAction(input: {
  status: ConversationPublishStatus
  /** Null: no pull request. Undefined: its state is not known yet. */
  pull: { branch: string; prState: ConversationPrState } | null | undefined
  /** The session branch is on GitHub (known without a running sandbox). */
  published?: boolean
}): "create" | "show" | null {
  const { status, pull, published } = input
  if (pull === undefined) return null
  // The pull request of an earlier branch says nothing about this branch.
  const prState =
    pull && pull.branch === (status?.branch ?? pull.branch)
      ? pull.prState
      : null
  if (prState === "open") return "show"
  if (prState === "merged") return null
  const hasCommits = status ? conversationCreatePrEnabled(status) : published
  return hasCommits ? "create" : null
}

/**
 * Which publish buttons show, in the header and above the composer. One CTA at a time: Sync wins while the branch is
 * dirty, except while Create PR runs. A PR that exists is a link next to Sync.
 * The pull request button is the CTA unless Sync is.
 */
export function conversationCtaPlan(input: {
  syncVisible: boolean
  createPrVisible: boolean
  createPrPending: boolean
  prExists: boolean
}): {
  sync: "cta" | "subtle" | null
  pullRequest: "create" | "show" | null
} {
  if (input.prExists) {
    return { sync: input.syncVisible ? "cta" : null, pullRequest: "show" }
  }
  if (input.createPrVisible && (!input.syncVisible || input.createPrPending)) {
    return {
      sync: input.syncVisible ? "subtle" : null,
      pullRequest: "create",
    }
  }
  return { sync: input.syncVisible ? "cta" : null, pullRequest: null }
}

/** Every error code the Commit+Push and Create PR routes answer. */
type PublishErrorCode =
  | "missing_conversation"
  | "missing_workspace"
  | "read_only"
  | "not_github"
  | "not_allowed"
  | "workspace_required"
  | "default_branch"
  | "other_branch"
  | "nothing_committed"
  | "no_changes"
  | "outside_root"
  | "format_file"
  | "upgrade_needed"
  | "legacy_knowledge"
  | "no_write_access"
  | "host_only_field"
  | "no_pr_access"
  | "pr_refused"
  | "stale_url"
  | "stale_generation"
  | "stale_sha"
  | "stale_default_branch"
  | "stale_connection"
  | "stale_binding"
  | "missing_sandbox"
  | "rebase_in_progress"
  | "session_moved"
  | "push_failed"
  | "turn_running"
  | "chat_starting"
  | "pr_merged"
  | "github_unavailable"
  | "sandbox_capacity"
  | "sandbox_unavailable"

const workspaceMoved = "The Workspace moved. Reload the page and try again."

const publishErrorMessages: Record<PublishErrorCode, string> = {
  missing_conversation: "This conversation no longer exists.",
  missing_workspace: "This conversation has no Workspace.",
  read_only: "This Workspace is read-only.",
  not_github: "This Workspace is not on GitHub.",
  not_allowed: "You can't publish from this conversation.",
  workspace_required: "This conversation needs a Workspace.",
  default_branch:
    "ctxpipe never pushes to the default branch. Ask the agent to work on its own branch.",
  other_branch:
    "The sandbox is on another branch. Ask the agent to switch back to the conversation branch.",
  nothing_committed: "There are no commits yet. Use Sync to commit the files.",
  no_changes: "There are no changes to publish.",
  outside_root:
    "The agent changed files outside the Workspace folder. Ask it to undo those changes.",
  format_file:
    "Only a ctxpipe upgrade can change .ctxpipe/workspace.yaml. Ask the agent to undo that change.",
  upgrade_needed:
    "This Workspace needs an upgrade before it can use files under sources/. Ask the agent to undo those changes, or upgrade the Workspace first.",
  legacy_knowledge:
    "The agent changed a file of knowledge from before Workspaces. That file is read-only until its repository is ingested again. Ask the agent to undo the change.",
  no_write_access: "The ctxpipe GitHub App can't push to this repository.",
  host_only_field:
    "Only ctxpipe can set generated_by and sources in front matter. Ask the agent to remove those changes from the branch, then publish again.",
  no_pr_access:
    "The ctxpipe GitHub App can't open pull requests. Give it the Pull requests: Read and write permission.",
  stale_url: workspaceMoved,
  stale_generation: workspaceMoved,
  stale_sha: workspaceMoved,
  stale_default_branch: workspaceMoved,
  stale_connection: workspaceMoved,
  stale_binding: workspaceMoved,
  missing_sandbox: "The sandbox stopped. Send a message to start it again.",
  rebase_in_progress: "A rebase is in progress. Ask the agent to finish it.",
  session_moved:
    "The branch on GitHub has commits ctxpipe did not push. Ask the agent to fetch and rebase.",
  push_failed: "Git or GitHub refused the push. Try again.",
  turn_running: "The agent is still working. Try again when the turn ends.",
  chat_starting: "The chat is starting. Try again in a few seconds.",
  pr_merged:
    "The pull request was merged. Send a message to continue on a new branch.",
  pr_refused: "GitHub refused the pull request.",
  github_unavailable: "GitHub did not answer. Try again.",
  sandbox_capacity: "Too many sandboxes are running. Try again later.",
  sandbox_unavailable: "The sandbox is not available. Try again.",
}

/**
 * The cause and the next step for a known backend error code, or undefined
 * for an unknown code. The text never shows the code itself.
 */
export function conversationErrorReason(code: string): string | undefined {
  return Object.hasOwn(publishErrorMessages, code)
    ? publishErrorMessages[code as PublishErrorCode]
    : undefined
}

/**
 * The text for a failed Sync (commit and push) or Create PR, in the toast and
 * above the composer.
 */
export function conversationPublishErrorMessage(
  action: "Sync" | "Create PR",
  error: unknown,
): string {
  const code = error instanceof Error ? error.message : String(error)
  if (code === "pr_refused") {
    const why = error instanceof ApiError ? error.body.message : undefined
    return why
      ? `${action} failed. GitHub refused the pull request: ${why.replace(/\.$/, "")}.`
      : `${action} failed. GitHub refused the pull request.`
  }
  const reason = conversationErrorReason(code)
  return reason ? `${action} failed. ${reason}` : `${action} failed (${code}).`
}
