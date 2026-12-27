import { createHash } from "node:crypto"

import { formatUnknownError } from "../../db/transientDbRetry.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { GranolaSourceScope } from "../../domain/workspace-sources/providers/granola.js"
import { gitBlobSha } from "../../domain/workspace-sources/stamp-sources.js"
import { syncSourceItems } from "../../domain/workspace-sources/sync-items.js"
import type { GranolaSyncProblem } from "../../lib/connection-config.js"
import {
  getGranolaConnection,
  getGranolaConnectionConfig,
  markGranolaConnectionRevoked,
  saveGranolaSyncResult,
} from "../../models/granola-connector.js"
import { getLogger } from "../../observability/logger.js"
import type { GitFileChange } from "../git/file-change.js"
import {
  getGranolaNote,
  GranolaStatusError,
  GranolaUnauthorizedError,
  listGranolaFolderNotes,
  listGranolaFolders,
} from "./client.js"
import {
  type GranolaListedNote,
  granolaFolderRoot,
  granolaNoteFile,
  granolaNotePath,
} from "./converter.js"

/** The newest notes that one folder keeps. */
const MAX_NOTES_PER_FOLDER = 1_000
/** At 5 requests a second, one sync reads notes for about 5 minutes. */
const MAX_NOTE_READS = 1_500
/** Raise it when the text of a note file changes: each note is read again. */
const FILE_FORMAT = 1
const DAY_MS = 24 * 60 * 60 * 1000

/** The text of a sync problem that does not stop the connection. */
export const GRANOLA_PROBLEMS: Record<GranolaSyncProblem, string> = {
  access:
    "Granola refuses the requests of ctxpipe. Check that the Granola plan is active, that the owner of the API key is not suspended, and that the IP allowlist of the Granola workspace allows ctxpipe. The last copy stays.",
  waiting:
    "The last sync did not copy all notes. The next sync copies the rest. To start it, select Sync now.",
}

const missingDetail = (folderId: string) =>
  `The Granola API key cannot read folder ${folderId}. Check that the folder exists and that the key can read it, or remove it from the source.`

/** The folders of one sync, with their newest notes. No note is read here. */
async function listFolders(input: {
  apiKey: string
  folderIds: readonly string[]
  existing: ReadonlyArray<{ path: string }>
}): Promise<Map<string, { name: string; notes: GranolaListedNote[] }>> {
  const names = new Map(
    (await listGranolaFolders(input.apiKey)).map(({ id, name }) => [id, name]),
  )
  const folders = new Map<
    string,
    { name: string; notes: GranolaListedNote[] }
  >()
  for (const folderId of input.folderIds) {
    const name = names.get(folderId)
    if (name === undefined) continue
    // The first sync takes 90 days. Later, the oldest copy sets the start, so
    // a copy stays while its note stays in the folder.
    const root = granolaFolderRoot(folderId)
    const [firstDay] = [
      new Date(Date.now() - 90 * DAY_MS).toISOString().slice(0, 10),
      ...input.existing.flatMap(({ path }) => {
        const day = path.startsWith(root)
          ? /^\d{4}-\d{2}-\d{2}(?=-)/.exec(path.slice(root.length))?.[0]
          : undefined
        return day && !Number.isNaN(Date.parse(day)) ? [day] : []
      }),
    ].sort() as [string, ...string[]]
    const notes = await listGranolaFolderNotes({
      apiKey: input.apiKey,
      folderId,
      // The filter gives the notes after this time, not at it.
      since: new Date(Date.parse(firstDay) - DAY_MS),
    })
    folders.set(folderId, {
      name,
      notes: notes
        .filter((note) => note.createdAt.slice(0, 10) >= firstDay)
        // Granola does not state an order of the list.
        .sort(
          (a, b) =>
            b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
        )
        .slice(0, MAX_NOTES_PER_FOLDER),
    })
  }
  return folders
}

/**
 * The reader of the notes in one sync. Granola gives a summary only in the
 * answer for one note, so it reads only a note whose copy in git is not the
 * current one.
 */
function noteReader(input: {
  apiKey: string
  existing: ReadonlyArray<{ path: string; sha: string | null }>
  /** The hashes of the copies that the last sync had. */
  before: ReadonlySet<string>
}) {
  // Null for a path that is not the same in each Workspace that owns it.
  const shaOf = new Map(input.existing.map((file) => [file.path, file.sha]))
  let readsLeft = MAX_NOTE_READS
  let failuresInARow = 0
  const result = {
    problem: null as GranolaSyncProblem | null,
    copies: [] as string[],
  }

  /** The file, `gone`, or `waiting` when ctxpipe cannot read the note now. */
  async function readNote(
    folder: { id: string; name: string },
    listed: GranolaListedNote,
  ): Promise<GitFileChange | "gone" | "waiting"> {
    if (readsLeft <= 0 || failuresInARow >= 5) return "waiting"
    readsLeft -= 1
    try {
      const note = await getGranolaNote(input.apiKey, listed.id)
      failuresInARow = 0
      // The note can leave the folder between the list and this read.
      if (!note?.folderIds.includes(folder.id)) return "gone"
      return granolaNoteFile(folder, note)
    } catch (error) {
      if (error instanceof GranolaUnauthorizedError) throw error
      if (error instanceof GranolaStatusError && error.status === 403) {
        // Each other note gives the same answer: do not ask again.
        readsLeft = 0
        result.problem = "access"
      }
      failuresInARow += 1
      getLogger().warn("Granola note read failed", {
        step: "granola.sources.note",
        error: formatUnknownError(error),
      })
      return "waiting"
    }
  }

  async function read(
    folder: { id: string; name: string },
    notes: readonly GranolaListedNote[],
  ) {
    const files: GitFileChange[] = []
    const preserve: string[] = []
    const copyHash = (path: string, sha: string, updatedAt: string) =>
      createHash("sha256")
        .update(
          JSON.stringify([FILE_FORMAT, path, sha, updatedAt, folder.name]),
        )
        .digest("hex")
        .slice(0, 16)
    for (const listed of notes) {
      const path = granolaNotePath(folder.id, listed)
      const sha = shaOf.get(path)
      const current = sha && copyHash(path, sha, listed.updatedAt)
      if (current && input.before.has(current)) {
        preserve.push(path)
        result.copies.push(current)
        continue
      }
      const note = await readNote(folder, listed)
      if (note === "gone") continue
      if (note === "waiting") {
        result.problem ??= "waiting"
        // The last copy stays, also when the note has a new title.
        preserve.push(
          ...[...shaOf.keys()].filter(
            (copy) =>
              copy.startsWith(granolaFolderRoot(folder.id)) &&
              copy.endsWith(`--${listed.id}.md`),
          ),
        )
        continue
      }
      files.push(note)
      result.copies.push(
        copyHash(note.path, gitBlobSha(note.content), listed.updatedAt),
      )
    }
    return { files, preserve }
  }
  return { read, result }
}

/**
 * The Granola adapter of the Workspace sources sync (ADR-092). Each sync lists
 * the notes of each selected folder, reads the new and the changed ones, and
 * writes their summaries under `granola/`. A note that left the folder goes
 * away in the same commit.
 */
export const granolaSourceAdapter: SourceAdapter<GranolaSourceScope> = {
  provider: "granola",
  managedPaths: (scope) => scope.folders.map(granolaFolderRoot),
  async fetch({
    orgId,
    connectionId,
    scopes,
    env,
    existing = [],
    countFailures,
  }) {
    const folderIds = [...new Set(scopes.flatMap((scope) => scope.folders))]
    const keepAll = { files: [], keepPaths: folderIds.map(granolaFolderRoot) }
    const connection = await getGranolaConnection(orgId, connectionId, env)
    if (!connection) throw new Error("The Granola connection does not exist")
    // A revoked connection keeps every file until a reconnect.
    if (connection.status === "revoked") return keepAll
    const { apiKey, apiKeyEnc } = connection
    const row = { orgId, connectionId, apiKeyEnc }

    // The lists come first: a list that fails must not delete a file, and it
    // fails the full sync. A refused key or plan has its own status, and a
    // retry does not help.
    let folders: Awaited<ReturnType<typeof listFolders>>
    try {
      folders = await listFolders({ apiKey, folderIds, existing })
    } catch (error) {
      const status = error instanceof GranolaStatusError ? error.status : null
      if (status === 401) await markGranolaConnectionRevoked(row)
      else if (status === 403)
        await saveGranolaSyncResult({
          ...row,
          result: { syncProblem: "access" },
        })
      else throw error
      return keepAll
    }

    const reader = noteReader({
      apiKey,
      existing,
      before: new Set(connection.copies),
    })
    let revoked = false
    const patch = await syncSourceItems({
      provider: "granola",
      orgId,
      connectionId,
      items: folderIds.map((id) => ({
        id,
        key: `folder:${id}`,
        root: granolaFolderRoot(id),
      })),
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      read: async ({ id }) => {
        const folder = folders.get(id)
        return folder
          ? reader.read({ id, name: folder.name }, folder.notes)
          : { missing: missingDetail(id) }
      },
      isRevoked: (error) => error instanceof GranolaUnauthorizedError,
      markRevoked: () => {
        revoked = true
        return markGranolaConnectionRevoked(row)
      },
    })
    // A key that stopped in the middle did not see each copy, so the hashes
    // of the last sync stay.
    if (!revoked)
      await saveGranolaSyncResult({
        ...row,
        result: {
          syncProblem: reader.result.problem,
          copies: reader.result.copies,
        },
      })
    return patch
  },
  /**
   * A refused key gives null here, and `syncStatus` shows it. A stored
   * `out_of_access` would stay after the reconnect, and the source would not
   * sync until the next projection.
   */
  async checkAccess({ orgId, connectionId, scope, env }) {
    const connection = await getGranolaConnection(orgId, connectionId, env)
    if (!connection) throw new Error("The Granola connection does not exist")
    if (connection.status === "revoked") return null
    try {
      const known = new Set(
        (await listGranolaFolders(connection.apiKey)).map(({ id }) => id),
      )
      const missing = scope.folders.filter((id) => !known.has(id))
      return missing.length ? missing.map(missingDetail).join("; ") : null
    } catch (error) {
      if (!(error instanceof GranolaUnauthorizedError)) throw error
      await markGranolaConnectionRevoked({
        orgId,
        connectionId,
        apiKeyEnc: connection.apiKeyEnc,
      })
      return null
    }
  },
  async syncStatus({ orgId, connectionId }) {
    const health = await getGranolaConnectionConfig(orgId, connectionId)
    const detail =
      health?.status === "revoked"
        ? "Granola does not accept the API key of this connection any more. Reconnect Granola on the Connectors page."
        : health?.syncProblem === "access"
          ? GRANOLA_PROBLEMS.access
          : null
    return detail ? { status: "out_of_access" as const, detail } : null
  },
}
