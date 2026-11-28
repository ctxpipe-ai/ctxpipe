/** One write-job kind per concern. Hydrate may enqueue several after a run. */
export const WORKSPACE_WRITE_JOB_KINDS = [
  "extract_ingest",
  "connector_mirror",
  "claims_upgrade",
  "rename_rewrite",
  // Retired (CTX-1710): admission ends an old job of this kind.
  "valid_from_persist",
  "semantic_merge",
  "ops_folder_map",
  "bootstrap",
  "ui_file_edit",
  "knowledge_maintenance",
  "import_key_cleanup",
  "ownership_migration",
  "unlink_retraction",
  "github_mirror_cleanup",
  "case_repair",
  "github_repository_rename",
] as const

export type WorkspaceWriteJobKind = (typeof WORKSPACE_WRITE_JOB_KINDS)[number]

/** Cap retries of one kind against one SHA. Other kinds are unaffected. */
export const WRITE_JOB_RETRY_CAP_PER_SHA = 3

/** Stable root SHA the job was planned against, not the tip after this write. */
export function writeJobLoopGuardSha(
  jobDesiredSha: string | null | undefined,
): string | null {
  const sha = jobDesiredSha?.trim() ?? ""
  return sha.length > 0 ? sha : null
}

const BOOTSTRAP_AGENTS_MD = "AGENTS.md"
const BOOTSTRAP_KNOWLEDGE_SKILL_PREFIX = ".agents/skills/ctxpipe-knowledge/"

export function isWorkspaceWriteJobKind(
  value: string,
): value is WorkspaceWriteJobKind {
  return (WORKSPACE_WRITE_JOB_KINDS as readonly string[]).includes(value)
}

export function isBootstrapAllowedPath(path: string): boolean {
  const normalised = path.replace(/^\/+/, "")
  return (
    normalised === BOOTSTRAP_AGENTS_MD ||
    normalised.startsWith(BOOTSTRAP_KNOWLEDGE_SKILL_PREFIX)
  )
}

export function writeJobQueueHttpDecision(
  writeStatus: string,
): { enqueue: true } | { enqueue: false; status: 400 | 409; error: string } {
  if (writeStatus === "writable") return { enqueue: true }
  if (writeStatus === "read_only") {
    return { enqueue: false, status: 400, error: "Workspace is read-only" }
  }
  return {
    enqueue: false,
    status: 409,
    error: "Workspace write status is unknown; retry when it is writable",
  }
}

export function shouldEnqueueWorkspaceWriteJob(input: {
  writeStatus: string
  jobGeneration: number
  desiredGeneration: number
}):
  | { enqueue: true }
  | { enqueue: false; reason: "paused" | "stale_generation" } {
  if (input.jobGeneration !== input.desiredGeneration) {
    return { enqueue: false, reason: "stale_generation" }
  }
  if (input.writeStatus !== "writable") {
    return { enqueue: false, reason: "paused" }
  }
  return { enqueue: true }
}

/** Recheck immediately before push so a relink cannot write the old remote. */
export function shouldPushWorkspaceWriteJob(input: {
  writeStatus: string
  jobGeneration: number
  desiredGeneration: number
  jobWorkspaceUrl: string
  desiredWorkspaceUrl: string
}):
  | { push: true }
  | { push: false; reason: "paused" | "stale_generation" | "stale_url" } {
  const enqueue = shouldEnqueueWorkspaceWriteJob(input)
  if (!enqueue.enqueue) {
    return { push: false, reason: enqueue.reason }
  }
  if (input.jobWorkspaceUrl !== input.desiredWorkspaceUrl) {
    return { push: false, reason: "stale_url" }
  }
  return { push: true }
}

export function kindsWithinRetryCap<T extends string>(input: {
  kinds: readonly T[]
  attemptsForSha: Readonly<Record<string, number>>
  cap?: number
}): T[] {
  const cap = input.cap ?? WRITE_JOB_RETRY_CAP_PER_SHA
  return input.kinds.filter((kind) => (input.attemptsForSha[kind] ?? 0) < cap)
}

export function shouldRetryWriteJobKind(input: {
  attemptsForSha: number
  remainderBefore: number
  remainderAfter: number
  hydrateReportsWork: boolean
}): boolean {
  if (!input.hydrateReportsWork) return false
  if (input.remainderAfter >= input.remainderBefore) return false
  return input.attemptsForSha < WRITE_JOB_RETRY_CAP_PER_SHA
}

/** First leftover enqueues; later hydrates only if that kind’s remainder shrank. */
export function shouldEnqueueAfterHydrate(input: {
  attemptsForSha: number
  remainderBefore: number
  remainderAfter: number
}): boolean {
  if (input.remainderAfter <= 0) return false
  if (input.attemptsForSha === 0) return true
  if (input.remainderBefore <= 0) {
    return input.attemptsForSha < WRITE_JOB_RETRY_CAP_PER_SHA
  }
  return shouldRetryWriteJobKind({
    attemptsForSha: input.attemptsForSha,
    remainderBefore: input.remainderBefore,
    remainderAfter: input.remainderAfter,
    hydrateReportsWork: true,
  })
}

/** Template fallback when the LLM subject is empty, timed out, or garbage. */
export function fallbackCommitSubject(input: {
  repoName: string
  trigger?: string
}): string {
  const repo = input.repoName.replace(/\s+/g, " ").trim() || "workspace"
  const trigger = input.trigger?.replace(/\s+/g, " ").trim()
  const line = trigger
    ? `ctxpipe - Knowledge update of ${repo} from ${trigger}`
    : `ctxpipe - Knowledge update of ${repo}`
  return line.replace(/[\r\n]+/g, " ").slice(0, 200)
}
