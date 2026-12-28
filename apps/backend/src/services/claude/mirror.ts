import { formatUnknownError } from "../../db/transientDbRetry.js"
import type { ClaudeSourceScope } from "../../domain/workspace-sources/providers/claude.js"
import type { ClaudeConnection } from "../../models/claude-connector.js"
import { getLogger } from "../../observability/logger.js"
import { gitBlobSha } from "../connectors/assets.js"
import type { GitFileChange } from "../git/file-change.js"
import {
  type ClaudeArtifact,
  ClaudeContentUnavailableError,
  ClaudeKeyError,
  ClaudeRateLimitedError,
  downloadClaudeArtifact,
  listClaudeArtifacts,
  relistClaudeArtifacts,
} from "./client.js"
import {
  claudeArtifactFile,
  claudeArtifactPath,
  claudeArtifactRoot,
  claudeArtifactVersion,
} from "./converter.js"

/** The reads in a row that can fail before the sync stops to read. */
const MAX_FAILED_READS = 5

/**
 * The time for the content reads of one sync. An organization can share any
 * number of artifacts, and all tools of the customer share the rate limit. The
 * sync writes what it read in this time, and the next sync goes on from there.
 */
const READ_TIME_MS = 20 * 60 * 1000

/** The most text of one sync, because it is one commit. The rest follows. */
const MAX_SYNC_BYTES = 64 * 1024 * 1024

/** An artifact in the mirror: its new file, or the path that stays. */
type MirroredArtifact = {
  id: string
  organization: string
  file: GitFileChange | null
  keep: string
}

export type ClaudeMirror = {
  artifacts: MirroredArtifact[]
  /** The next values of the stored config. */
  state: Required<Pick<ClaudeConnection, "artifacts" | "organizations">>
}

/**
 * Read the artifacts that the scopes select. The full list comes first, and
 * an error in it leaves this function, so a partial list deletes no file.
 * Then only the content of new and changed artifacts is read, one after the
 * other, so the sync stays below the shared rate limit.
 */
export async function mirrorClaudeArtifacts(input: {
  connection: ClaudeConnection
  scopes: readonly ClaudeSourceScope[]
  existing: ReadonlyArray<{ path: string; sha: string | null }>
}): Promise<ClaudeMirror> {
  const { connection, scopes } = input
  const { apiKey } = connection
  const organizations = [...new Set(scopes.map((scope) => scope.organization))]
  const list = await listClaudeArtifacts({ apiKey, organizations })

  const full = new Set(
    scopes
      .filter((scope) => !scope.artifacts)
      .map((scope) => scope.organization),
  )
  const roots = new Set(
    scopes.flatMap((scope) =>
      (scope.artifacts ?? []).map((id) =>
        claudeArtifactRoot(scope.organization, id),
      ),
    ),
  )
  const existing = new Map(input.existing.map(({ path, sha }) => [path, sha]))
  const before = connection.artifacts ?? {}
  const written: ClaudeMirror["state"]["artifacts"] = {}
  const mirrored = new Map<string, MirroredArtifact>()
  const stopAt = Date.now() + READ_TIME_MS
  let bytes = 0
  let failed = 0
  let waiting = 0
  for (const { cursor, artifacts } of list.pages) {
    const changed: ClaudeArtifact[] = []
    for (const artifact of artifacts) {
      const { id, organization } = artifact
      const root = claudeArtifactRoot(organization, id)
      if (!full.has(organization) && !roots.has(root)) continue
      if (mirrored.has(id)) continue
      const last = before[id]
      if (last) written[id] = last
      const path = claudeArtifactPath(artifact)
      const same =
        last?.version === claudeArtifactVersion(artifact) &&
        existing.get(path) === last.sha
      mirrored.set(id, {
        id,
        organization,
        file: null,
        // Until its next read, a changed artifact keeps its old file, which
        // can have another name.
        keep: same ? path : root,
      })
      if (!same) changed.push(artifact)
    }
    while (changed.length) {
      if (
        failed >= MAX_FAILED_READS ||
        bytes > MAX_SYNC_BYTES ||
        Date.now() > stopAt
      ) {
        waiting += changed.length
        break
      }
      // At most ten reads between two checks of the sharing state.
      const group = changed.splice(0, 10)
      try {
        // No endpoint gives one artifact, so the same list page tells if the
        // organization can still read each one, and its version now.
        const now = await relistClaudeArtifacts({
          apiKey,
          organizations,
          cursor,
          ids: group.map(({ id }) => id),
        })
        for (const id of now.withdrawn) {
          mirrored.delete(id)
          delete written[id]
        }
        for (const { id, organization } of group) {
          const artifact = now.shared.get(id)
          // It is not on this page any more. It is not read, and the next
          // full list decides about its files.
          if (artifact?.organization !== organization) continue
          const file = await readArtifact(apiKey, artifact).catch((error) => {
            if (
              error instanceof ClaudeKeyError ||
              error instanceof ClaudeRateLimitedError
            )
              throw error
            failed += 1
            warn(connection, error)
            return null
          })
          if (failed >= MAX_FAILED_READS) break
          if (!file) continue
          failed = 0
          const content = Buffer.from(file.content, "utf8")
          bytes += content.length
          mirrored.set(id, { id, organization, file, keep: file.path })
          written[id] = {
            version: claudeArtifactVersion(artifact),
            sha: gitBlobSha(content),
          }
        }
      } catch (error) {
        if (error instanceof ClaudeKeyError) throw error
        // A rate limit that does not end, or no list: the next sync goes on.
        failed = MAX_FAILED_READS
        warn(connection, error)
      }
    }
  }
  if (waiting)
    getLogger().warn("Claude artifacts wait for the next sync", {
      step: "claude.sources.read",
      connectionId: connection.connectionId,
      waiting,
    })
  const covered = { ...connection.organizations }
  for (const id of organizations)
    if (list.organizations.has(id)) covered[id] = "artifacts"
    else if (covered[id]) covered[id] = "empty"
  return {
    artifacts: [...mirrored.values()],
    state: { artifacts: written, organizations: covered },
  }
}

/** The file of one artifact, or null when Claude has no content for it now. */
async function readArtifact(
  apiKey: string,
  artifact: ClaudeArtifact,
): Promise<GitFileChange | null> {
  // Only a Doc and a Sheet have no version. For another kind, the current
  // content can be a version that the owner did not publish.
  const noVersion =
    artifact.versionId === null &&
    !["claude_docs", "claude_sheets"].includes(artifact.type)
  if (noVersion) return claudeArtifactFile(artifact, null)
  try {
    const content = await downloadClaudeArtifact(apiKey, artifact)
    return content && (await claudeArtifactFile(artifact, content))
  } catch (error) {
    if (error instanceof ClaudeContentUnavailableError)
      return claudeArtifactFile(artifact, null)
    throw error
  }
}

function warn(connection: ClaudeConnection, error: unknown) {
  getLogger().warn("Claude artifact read failed", {
    step: "claude.sources.read",
    connectionId: connection.connectionId,
    error: formatUnknownError(error),
  })
}
