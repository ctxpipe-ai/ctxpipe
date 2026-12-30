import { skippedFileFixable } from "./skipped-files"
import type { Workspace, WorkspaceDetail, WorkspaceStorePhase } from "./types"

export type WorkspaceHydrateView =
  | "waiting_for_tip"
  | "hydrating"
  | "failed"
  | "ready"

export function workspaceProjectionReady(input: {
  activeProjectionSha: string | null
}): boolean {
  return Boolean(input.activeProjectionSha)
}

export function workspaceHydrateView(input: {
  hydrateStatus: string
  desiredSha?: string | null
  hydrateError?: string | null
  activeProjectionSha?: string | null
}): WorkspaceHydrateView {
  if (input.hydrateStatus === "failed") return "failed"
  if (input.hydrateStatus !== "ready" && input.hydrateError) return "failed"
  if (input.hydrateStatus === "ready") {
    if (
      input.desiredSha &&
      input.activeProjectionSha &&
      input.desiredSha !== input.activeProjectionSha
    ) {
      return "hydrating"
    }
    return "ready"
  }
  if (!input.desiredSha) return "waiting_for_tip"
  return "hydrating"
}

export function workspaceHydrateInFlight(input: {
  hydrateStatus: string
  desiredSha?: string | null
  hydrateError?: string | null
  activeProjectionSha?: string | null
}): boolean {
  const view = workspaceHydrateView(input)
  return view === "waiting_for_tip" || view === "hydrating"
}

export function workspacePrepareNeedsPoll(input: {
  hydrateStatus: string
  desiredSha?: string | null
  hydrateError?: string | null
  activeProjectionSha?: string | null
  writeStatus?: string | null
  readOnlyReason?: string | null
  hydratePhases?: { graph: WorkspaceStorePhase }
}): boolean {
  if (
    workspaceProjectionReady({
      activeProjectionSha: input.activeProjectionSha ?? null,
    })
  ) {
    return (
      workspaceHydrateInFlight(input) ||
      writeCheckInFlight(input) ||
      input.hydratePhases?.graph.kind === "pending"
    )
  }
  return workspaceHydrateView(input) !== "failed"
}

/**
 * A write-access check is in progress. `unknown` with a reason is a failed
 * check: the UI stops its fast poll.
 */
export function writeCheckInFlight(input: {
  writeStatus?: string | null
  readOnlyReason?: string | null
}): boolean {
  return input.writeStatus === "unknown" && !input.readOnlyReason
}

/** The error text of ctxpipe for a repository that GitHub does not give it. */
export function isNoAccessError(error: string | null | undefined): boolean {
  return error?.startsWith("ctxpipe has no access to this repository.") ?? false
}

/**
 * The linked repositories that ctxpipe could not index because it has no
 * access. ctxpipe tries them again when GitHub gives the access back.
 */
export function repositoriesWithoutAccess(input: {
  linkedRepositories?: WorkspaceDetail["linkedRepositories"]
}) {
  return (input.linkedRepositories ?? []).filter(
    (repository) =>
      repository.indexingStatus === "failed" &&
      isNoAccessError(repository.indexingError),
  )
}

/** The fast poll for a running write-access check stops after this time. */
export const WRITE_CHECK_POLL_CAP_MS = 3 * 60_000

const FAST_POLL_MS = 2000

/**
 * The slow poll of a Workspace that a person or GitHub can unblock outside
 * this page. Each read makes the backend check again, at most once a minute,
 * so the page shows the fix without a reload.
 */
export const SLOW_POLL_MS = 30_000

/**
 * How often a page reads the write access of a Workspace again: fast while a
 * check runs, slow while it is `stalled` or something blocks writes.
 */
export function writeAccessPollMs(
  workspace: Pick<
    Workspace,
    "writeStatus" | "readOnlyReason" | "conversationWritable"
  >,
  options: { stalled: boolean },
): number | false {
  if (writeCheckInFlight(workspace))
    return options.stalled ? SLOW_POLL_MS : FAST_POLL_MS
  return workspace.writeStatus === "writable" || workspace.conversationWritable
    ? false
    : SLOW_POLL_MS
}

/**
 * How often the Workspace page reads the Workspace again. A write check comes
 * first: it also runs when the files failed to load. Files that failed, and
 * repositories without access, can load again after access returns. Someone can
 * fix a skipped file on GitHub. So the page keeps a slow poll for them.
 */
export function workspacePollMs(
  workspace: Parameters<typeof writeAccessPollMs>[0] &
    Parameters<typeof workspacePrepareNeedsPoll>[0] &
    Parameters<typeof repositoriesWithoutAccess>[0] &
    Pick<WorkspaceDetail, "skippedFiles">,
  options: { stalled: boolean },
): number | false {
  const access = writeAccessPollMs(workspace, options)
  if (writeCheckInFlight(workspace)) return access
  if (workspacePrepareNeedsPoll(workspace)) return FAST_POLL_MS
  return (
    access ||
    (workspaceHydrateView(workspace) === "failed" ||
    repositoriesWithoutAccess(workspace).length ||
    workspace.skippedFiles?.some(skippedFileFixable)
      ? SLOW_POLL_MS
      : false)
  )
}
