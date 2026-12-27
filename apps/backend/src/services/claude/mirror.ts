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
  claudeArtifactRoot,
  claudeArtifactVersion,
} from "./converter.js"

/**
 * The most artifacts of a source with no list. Each changed artifact is one
 * request, and all tools of the customer share 600 requests each minute.
 */
export const CLAUDE_SOURCE_MAX_SHARED = 1_000

/** The reads between two checks of the sharing state. */
const READS_FOR_EACH_CHECK = 10

/** The reads that can fail before the sync stops to read. */
const MAX_FAILED_READS = 5

/** An artifact in the mirror: its new file, or none when its files stay. */
type MirroredArtifact = {
  id: string
  organization: string
  file: GitFileChange | null
}

export type ClaudeMirror = {
  /** Each organization for which the key gives an artifact, shared or not. */
  organizations: ReadonlySet<string>
  /** The organizations that share too many artifacts for a full source. */
  tooMany: ReadonlySet<string>
  artifacts: MirroredArtifact[]
  /** The next value of `config.artifacts`. */
  state: NonNullable<ClaudeConnection["artifacts"]>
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
  const { connection, scopes, existing } = input
  const { apiKey } = connection
  const organizations = [...new Set(scopes.map((scope) => scope.organization))]
  const list = await listClaudeArtifacts({ apiKey, organizations })

  const shared = new Map<string, number>()
  for (const { artifacts } of list.pages)
    for (const { organization } of artifacts)
      shared.set(organization, (shared.get(organization) ?? 0) + 1)
  const full = scopes
    .filter((scope) => !scope.artifacts)
    .map((scope) => scope.organization)
  const tooMany = new Set(
    full.filter((id) => (shared.get(id) ?? 0) > CLAUDE_SOURCE_MAX_SHARED),
  )
  const roots = new Set(
    scopes.flatMap((scope) =>
      (scope.artifacts ?? []).map((id) =>
        claudeArtifactRoot(scope.organization, id),
      ),
    ),
  )
  const isSelected = ({ organization, id }: ClaudeArtifact) =>
    (full.includes(organization) && !tooMany.has(organization)) ||
    roots.has(claudeArtifactRoot(organization, id))

  const shas = new Set(existing.flatMap(({ sha }) => sha ?? []))
  const before = connection.artifacts ?? {}
  const state: ClaudeMirror["state"] = {}
  const mirrored = new Map<string, MirroredArtifact>()
  let failed = 0
  for (const { cursor, artifacts } of list.pages) {
    const changed: ClaudeArtifact[] = []
    for (const artifact of artifacts) {
      const { id, organization } = artifact
      if (!isSelected(artifact) || mirrored.has(id)) continue
      mirrored.set(id, { id, organization, file: null })
      const last = before[id]
      if (last) state[id] = last
      const same =
        last?.version === claudeArtifactVersion(artifact) && shas.has(last.sha)
      if (!same) changed.push(artifact)
    }
    while (changed.length && failed < MAX_FAILED_READS) {
      const group = changed.splice(0, READS_FOR_EACH_CHECK)
      try {
        // No endpoint gives one artifact, so the same list page tells if the
        // organization can still read each one, and its version now.
        const now = new Map(
          (await relistClaudeArtifacts({ apiKey, organizations, cursor })).map(
            (artifact) => [artifact.id, artifact],
          ),
        )
        for (const { id, organization } of group) {
          const artifact = now.get(id)
          // It is not shared any more, or it moved to the next page. It is
          // not read, and the next full list decides about its files.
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
          mirrored.set(id, { id, organization, file })
          state[id] = {
            version: claudeArtifactVersion(artifact),
            sha: gitBlobSha(Buffer.from(file.content, "utf8")),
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
  return {
    organizations: list.organizations,
    tooMany,
    artifacts: [...mirrored.values()],
    state,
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
