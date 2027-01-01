import { REPOSITORY_GONE_MESSAGE } from "../domain/codeIngestion/repositoryGone.js"
import { GIT_REMOTE_ACCESS_MESSAGES } from "../services/git/clone-tree.js"
import { plainGitRefusalReason } from "../services/git/plain-git-remote.js"
import { hasErrorName, namedError } from "./error-name.js"

/** User-visible copy when codesearch ingest hits a cgroup/OOM kill. */
export const CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY =
  "Codebase didn't fit available memory"

const MEMORY_FIT_MESSAGE_RE =
  /exit code 137\b|\bENOMEM\b|codebase didn't fit available memory/i

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined
  const code = (error as NodeJS.ErrnoException).code
  return typeof code === "string" ? code : undefined
}

function collectErrors(error: unknown): unknown[] {
  const out: unknown[] = []
  const queue: unknown[] = [error]
  const seen = new Set<unknown>()
  while (queue.length > 0) {
    const current = queue.shift()
    if (current == null || seen.has(current)) continue
    seen.add(current)
    out.push(current)
    if (current && typeof current === "object" && "cause" in current) {
      queue.push((current as { cause: unknown }).cause)
    }
  }
  return out
}

function matchesMessage(item: unknown, pattern: RegExp): boolean {
  if (typeof item === "string") return pattern.test(item)
  return item instanceof Error && pattern.test(item.message)
}

export function isMemoryFitFailure(error: unknown): boolean {
  for (const item of collectErrors(error)) {
    if (matchesMessage(item, MEMORY_FIT_MESSAGE_RE)) return true
    if (errorCode(item) === "ENOMEM") return true
  }
  return false
}

/** Undici gave up waiting for response headers. The server may still be working. */
export function isHeadersTimeout(error: unknown): boolean {
  for (const item of collectErrors(error)) {
    if (errorCode(item) === "UND_ERR_HEADERS_TIMEOUT") return true
    if (matchesMessage(item, /headers timeout/i)) return true
  }
  return false
}

/** Undici/socket death of the codesearch task — only remap at codesearch HTTP phases. */
export function isCodesearchTaskDeath(error: unknown): boolean {
  for (const item of collectErrors(error)) {
    if (matchesMessage(item, /fetch failed/i)) return true
    const code = errorCode(item)
    if (code === "ECONNRESET" || code === "EPIPE") return true
  }
  return false
}

export const INGESTION_CANCELED_MESSAGE = "Repository ingestion canceled"

/** The texts of a failed index run that ctxpipe wrote for the user. */
const KNOWN_INDEXING_ERRORS: ReadonlySet<string> = new Set([
  ...Object.values(GIT_REMOTE_ACCESS_MESSAGES),
  REPOSITORY_GONE_MESSAGE,
  INGESTION_CANCELED_MESSAGE,
])

/**
 * The text that a repository shows for a failed index run. A known text, and
 * the rule that refused a plain git URL, stay. Each other error gives
 * `fallback`: its own text is for the log.
 */
export function userFacingIndexingError(
  thrown: unknown,
  fallback = "Repository ingestion failed",
): string {
  const error = namedError(thrown)
  const text = (error.message ?? "").trim()
  if (isMemoryFitFailure(thrown) || isMemoryFitFailure(text))
    return CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY
  if (hasErrorName(error, "PlainGitUrlError"))
    return plainGitRefusalReason({ message: text })
  return KNOWN_INDEXING_ERRORS.has(text) ? text : fallback
}

export function memoryFitLogFields(error: unknown): {
  errno?: string
  cause?: string
} {
  const fields: { errno?: string; cause?: string } = {}
  for (const item of collectErrors(error)) {
    const code = errorCode(item)
    if (code && fields.errno == null) fields.errno = code
    if (item instanceof Error && item !== error && fields.cause == null) {
      fields.cause = item.message
    }
  }
  return fields
}
