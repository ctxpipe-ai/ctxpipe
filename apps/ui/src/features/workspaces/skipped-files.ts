import type { WorkspaceSkippedFile } from "./types"

/** Why hydrate skipped a file, in plain words. */
const skippedReasonCopy: Record<WorkspaceSkippedFile["reason"], string> = {
  malformed: "Front matter is not valid",
  duplicate_repository:
    "Repeats a linked repository or the Workspace's own repository",
  merge_conflict:
    "This file has unresolved merge markers. Keep the right version and remove the markers.",
}

/** What the agent must do for each cause that it can fix, for one file. */
const fixInstruction: Partial<Record<WorkspaceSkippedFile["reason"], string>> =
  {
    malformed: "Fix the front matter of this file so that it is valid",
    merge_conflict:
      "Keep the right version of each marked part of this file and remove the markers",
  }

/**
 * Is the skipped file in the Workspace repository, so that a user can fix it.
 * ctxpipe builds a legacy overlay file from its database: no edit of the
 * repository fixes it.
 */
export function skippedFileInGit(file: WorkspaceSkippedFile): boolean {
  return file.source !== "legacy-overlay"
}

/** Why hydrate skipped one file, with its cause. */
export function skippedFileCopy(file: WorkspaceSkippedFile): string {
  return skippedFileInGit(file)
    ? skippedReasonCopy[file.reason]
    : "Knowledge from before Workspaces. ctxpipe shows it from its database, so it cannot be fixed here."
}

/**
 * Does the skipped file need the user: front matter or merge markers in a file
 * of Git. Only a result of an earlier version has the reason
 * `duplicate_repository`: the next load of the graph removes it.
 */
export function skippedFileFixable(file: WorkspaceSkippedFile): boolean {
  return fixInstruction[file.reason] !== undefined && skippedFileInGit(file)
}

/**
 * The chat prompt that asks the agent to fix skipped files. Give it only
 * files that `skippedFileFixable` accepts.
 */
export function skippedFilesFixPrompt(
  files: readonly WorkspaceSkippedFile[],
): string {
  const [only] = files
  if (only && files.length === 1)
    return `Hydrate skipped ${only.path}: ${skippedFileCopy(only).replace(/\.$/, "")}. ${fixInstruction[only.reason]}, then open the change.`
  const list = files
    .map((file) => `${file.path} (${skippedFileCopy(file)})`)
    .join(", ")
  return `Hydrate skipped these files: ${list}. Fix each file as its cause says, then open the change.`
}
