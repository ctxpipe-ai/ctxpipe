import { normalizeWorkspaceRepositoryUrl } from "./slug.js"

export const WORKSPACE_WRITE_STATUSES = {
  unknown: "unknown",
  writable: "writable",
  read_only: "read_only",
} as const

type WorkspaceWriteStatus =
  (typeof WORKSPACE_WRITE_STATUSES)[keyof typeof WORKSPACE_WRITE_STATUSES]

export const WRITE_STATUS_REASONS = {
  nonGithubHost:
    "This remote is not GitHub. ctxpipe can hydrate, search, and chat with it, but cannot commit or push to it. Relink to a GitHub repository that the App can write to.",
  githubNotConnected:
    "GitHub is not connected for this organization. An owner or admin must install the GitHub App and add this repository to the installation.",
  notInInstallation:
    "The GitHub App has no access to this repository. An owner of the GitHub account can give access.",
  contentsWriteDenied:
    "The GitHub App cannot write to this repository. An owner of the GitHub account can approve the permission Contents: Read and write.",
  protectedBranch:
    "The default branch is protected. Jobs cannot push it; conversation chat can still push a session branch and open a pull request.",
  /** The format file names a newer format than this code (`workspace-format.ts`). */
  formatAhead:
    "This Workspace needs a newer ctxpipe version. ctxpipe can read it, but it cannot write to it until you upgrade ctxpipe.",
  /** The format file is not valid (`workspace-format.ts`). */
  formatInvalid:
    "The file .ctxpipe/workspace.yaml is not valid. ctxpipe can read this Workspace, but it cannot write to it until the file is repaired.",
  /** Kept with `unknown`: GitHub failed or limited the probe, and no earlier answer is known. */
  checkFailed:
    "ctxpipe could not check write access because GitHub returned an error or a rate limit. ctxpipe checks again automatically.",
} as const

/** The step that ends a Workspace state that blocks writes. */
export const WRITE_ACCESS_FIXES = [
  /** Give the GitHub App access, on GitHub. */
  "github_access",
  "select_repository",
  /** Repair `.ctxpipe/workspace.yaml` in the repository. */
  "format_file",
  "check_again",
  /** Install a newer ctxpipe version. */
  "upgrade_ctxpipe",
] as const

type WriteAccessFix = (typeof WRITE_ACCESS_FIXES)[number]

/** The fix for a stored reason, or null when no step of a user ends the state. */
export function writeAccessFix(reason: string | null): WriteAccessFix | null {
  switch (reason) {
    case WRITE_STATUS_REASONS.notInInstallation:
    case WRITE_STATUS_REASONS.contentsWriteDenied:
      return "github_access"
    case WRITE_STATUS_REASONS.nonGithubHost:
    case WRITE_STATUS_REASONS.githubNotConnected:
      return "select_repository"
    case WRITE_STATUS_REASONS.formatInvalid:
      return "format_file"
    case WRITE_STATUS_REASONS.checkFailed:
      return "check_again"
    case WRITE_STATUS_REASONS.formatAhead:
      return "upgrade_ctxpipe"
    default:
      return null
  }
}

export type WorkspaceWriteProbe = {
  writeStatus: WorkspaceWriteStatus
  readOnlyReason: string | null
}

export function githubRepoFullNameFromWorkspaceUrl(url: string): string | null {
  const normalized = normalizeWorkspaceRepositoryUrl(url)
  try {
    const parsed = new URL(normalized)
    if (parsed.hostname.toLowerCase() !== "github.com") return null
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/")
    if (parts.length < 2 || !parts[0] || !parts[1]) return null
    return `${parts[0]}/${parts[1]}`
  } catch {
    return null
  }
}

export function classifyWorkspaceWriteHost(url: string): "github" | "other" {
  return githubRepoFullNameFromWorkspaceUrl(url) ? "github" : "other"
}

/**
 * Binding classification only. GitHub + a connection is `unknown` until a
 * live permission probe (or a successful write) proves writable.
 */
export function writeStatusFromClassification(input: {
  workspaceRepositoryUrl: string
  githubConnectionId: string | null | undefined
}): WorkspaceWriteProbe {
  if (classifyWorkspaceWriteHost(input.workspaceRepositoryUrl) === "other") {
    return {
      writeStatus: WORKSPACE_WRITE_STATUSES.read_only,
      readOnlyReason: WRITE_STATUS_REASONS.nonGithubHost,
    }
  }
  if (input.githubConnectionId) {
    return {
      writeStatus: WORKSPACE_WRITE_STATUSES.unknown,
      readOnlyReason: null,
    }
  }
  return {
    writeStatus: WORKSPACE_WRITE_STATUSES.read_only,
    readOnlyReason: WRITE_STATUS_REASONS.githubNotConnected,
  }
}

export function isProtectedDefaultBranchGithubError(error: {
  status?: number
  message?: string
}): boolean {
  if (error.status !== 403) return false
  const message = (error.message ?? "").toLowerCase()
  return (
    message.includes("protected") ||
    message.includes("ruleset") ||
    message.includes("required status")
  )
}

export function isGithubRateLimitError(error: {
  status?: number
  message?: string
  response?: { headers: Record<string, unknown> }
}): boolean {
  if (error.status === 429) return true
  const headers = error.response?.headers
  const message = (error.message ?? "").toLowerCase()
  return (
    error.status === 403 &&
    (message.includes("rate limit") ||
      // The older text of a secondary rate limit.
      message.includes("abuse detection") ||
      headers?.["retry-after"] !== undefined ||
      String(headers?.["x-ratelimit-remaining"]) === "0")
  )
}

/**
 * GitHub refuses a token (422) for a repository that the installation does
 * not have, and any token (403) for a suspended installation.
 */
export function isNoGithubAccessError(error: {
  status?: number
  message?: string
}): boolean {
  const message = (error.message ?? "").toLowerCase()
  return (
    error.status === 404 ||
    (error.status === 422 && !message.includes("permissions requested")) ||
    (error.status === 403 && message.includes("suspended"))
  )
}

/**
 * Maps a live GitHub error to Workspace writeStatus.
 * Protected default is not read-only: the App can still push a session branch.
 * Other errors (5xx, rate limit, network) keep `unknown` with the
 * `checkFailed` reason, which is a definite result of this probe.
 */
export function writeStatusFromGithubProbeError(error: {
  status?: number
  message?: string
  response?: { headers: Record<string, unknown> }
}): WorkspaceWriteProbe {
  if (isNoGithubAccessError(error)) {
    return {
      writeStatus: WORKSPACE_WRITE_STATUSES.read_only,
      readOnlyReason: WRITE_STATUS_REASONS.notInInstallation,
    }
  }
  if (isProtectedDefaultBranchGithubError(error)) {
    return writableWorkspaceWriteProbe()
  }
  if (
    error.status === 422 ||
    (error.status === 403 && !isGithubRateLimitError(error))
  ) {
    return {
      writeStatus: WORKSPACE_WRITE_STATUSES.read_only,
      readOnlyReason: WRITE_STATUS_REASONS.contentsWriteDenied,
    }
  }
  return {
    writeStatus: WORKSPACE_WRITE_STATUSES.unknown,
    readOnlyReason: WRITE_STATUS_REASONS.checkFailed,
  }
}

export function githubConnectionIdForWriteProbe(input: {
  requested: string | null | undefined
  existing: string | null
}): string | null {
  if (input.requested !== undefined) return input.requested
  return input.existing
}

function writableWorkspaceWriteProbe(): WorkspaceWriteProbe {
  return {
    writeStatus: WORKSPACE_WRITE_STATUSES.writable,
    readOnlyReason: null,
  }
}

export type GithubRepoPermissionBits = {
  admin?: boolean | null
  maintain?: boolean | null
  push?: boolean | null
  pull?: boolean | null
  contents?: string | boolean | null
}

/**
 * GitHub App installation tokens often expose `contents: "write"` instead of
 * the user-token `push` bit. Treat either as writable.
 */
export function githubInstallationCanPush(
  permissions: GithubRepoPermissionBits | null | undefined,
): boolean {
  if (!permissions) return false
  if (
    permissions.admin === true ||
    permissions.push === true ||
    permissions.maintain === true
  ) {
    return true
  }
  if (permissions.contents === true) return true
  if (typeof permissions.contents === "string") {
    const contents = permissions.contents.toLowerCase()
    return contents === "write" || contents === "admin"
  }
  return false
}

export type GithubRepoWriteView = {
  defaultBranch: string
  canPush: boolean
}

type WorkspaceWriteProbeResult = WorkspaceWriteProbe & {
  defaultBranch: string | null
}

type WorkspaceWriteViewFetcher = (input: {
  orgId: string
  githubConnectionId?: string | null
  repoFullName: string
}) => Promise<GithubRepoWriteView>

/**
 * The write access to store after a probe, or null to keep the stored one:
 * when GitHub does not answer, the last answer stays. An outage is not a
 * change of access.
 */
export function nextPersistedWriteProbe(input: {
  currentStatus: string
  probe: WorkspaceWriteProbe
}): WorkspaceWriteProbe | null {
  const { currentStatus, probe } = input
  return probe.readOnlyReason === WRITE_STATUS_REASONS.checkFailed &&
    currentStatus !== WORKSPACE_WRITE_STATUSES.unknown
    ? null
    : probe
}

/** Live GitHub permission/default-branch probe. Classification is not enough. */
export async function probeWorkspaceWriteAccess(input: {
  workspaceRepositoryUrl: string
  githubConnectionId: string | null | undefined
  orgId?: string
  fetchWriteView?: WorkspaceWriteViewFetcher
}): Promise<WorkspaceWriteProbeResult> {
  const classified = writeStatusFromClassification(input)
  if (classified.writeStatus !== WORKSPACE_WRITE_STATUSES.unknown) {
    return { ...classified, defaultBranch: null }
  }
  const repoFullName = githubRepoFullNameFromWorkspaceUrl(
    input.workspaceRepositoryUrl,
  )
  if (!repoFullName || !input.githubConnectionId) {
    return { ...classified, defaultBranch: null }
  }
  if (!input.fetchWriteView) {
    return { ...classified, defaultBranch: null }
  }
  if (!input.orgId) {
    return { ...classified, defaultBranch: null }
  }
  try {
    const view = await input.fetchWriteView({
      orgId: input.orgId,
      githubConnectionId: input.githubConnectionId,
      repoFullName,
    })
    if (!view.canPush) {
      return {
        writeStatus: WORKSPACE_WRITE_STATUSES.read_only,
        readOnlyReason: WRITE_STATUS_REASONS.contentsWriteDenied,
        defaultBranch: view.defaultBranch || null,
      }
    }
    return {
      ...writableWorkspaceWriteProbe(),
      defaultBranch: view.defaultBranch || null,
    }
  } catch (error) {
    return {
      ...writeStatusFromGithubProbeError(
        error as { status?: number; message?: string },
      ),
      defaultBranch: null,
    }
  }
}
