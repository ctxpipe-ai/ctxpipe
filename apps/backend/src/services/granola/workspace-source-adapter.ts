import { createHash } from "node:crypto"

import { formatUnknownError } from "../../db/transientDbRetry.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { GranolaSourceScope } from "../../domain/workspace-sources/providers/granola.js"
import { gitBlobSha } from "../../domain/workspace-sources/stamp-sources.js"
import {
  SOURCE_ITEM_MAX_TRIES,
  syncSourceItems,
} from "../../domain/workspace-sources/sync-items.js"
import type { GranolaSyncProblem } from "../../lib/connection-config.js"
import {
  getGranolaConnection,
  getGranolaConnectionConfig,
  markGranolaConnectionRevoked,
  saveGranolaSyncResult,
} from "../../models/granola-connector.js"
import { getLogger, log } from "../../observability/logger.js"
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
  type GranolaNote,
  granolaFolderRoot,
  granolaNoteFile,
  granolaNotePath,
} from "./converter.js"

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

/**
 * The folder, the day and the note id in the path of a note file, or null for
 * a file that ctxpipe did not write.
 */
function notePathParts(path: string) {
  const [, root, day, id] =
    /^(granola\/folders\/[^/]+\/)(\d{4}-\d{2}-\d{2})-[^/]+--(not_[A-Za-z0-9]{14})\.md$/.exec(
      path,
    ) ?? []
  return root && day && id && !Number.isNaN(Date.parse(day))
    ? { root, day, id }
    : null
}

/** The first day of a first sync, which takes 90 days. */
const firstSyncDay = () =>
  new Date(Date.now() - 90 * DAY_MS).toISOString().slice(0, 10)

/**
 * The first day of the notes of a folder, by folder root. After the first
 * sync, the oldest copy sets the start, so a copy stays while its note stays in
 * the folder.
 */
function firstNoteDays(paths: readonly string[]): (root: string) => string {
  const start = firstSyncDay()
  const days = new Map<string, string>()
  for (const path of paths) {
    const note = notePathParts(path)
    if (note && note.day < (days.get(note.root) ?? start))
      days.set(note.root, note.day)
  }
  return (root) => days.get(root) ?? start
}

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
  // The start of the Workspace with the oldest copy. `fileFilter` applies the
  // start of each Workspace.
  const firstDays = firstNoteDays(input.existing.map(({ path }) => path))
  for (const folderId of input.folderIds) {
    const name = names.get(folderId)
    if (name === undefined) continue
    const firstDay = firstDays(granolaFolderRoot(folderId))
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
        ),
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
  /** The number of folders that the sync reads. */
  folders: number
  existing: ReadonlyArray<{ path: string; sha: string | null }>
  /** The hashes of the copies that the last sync had. */
  before: ReadonlySet<string>
}) {
  // Null for a path that is not the same in each Workspace that owns it.
  const shaOf = new Map(input.existing.map((file) => [file.path, file.sha]))
  /** The copies of a note in a folder, also with an old title. */
  const copiesOf = new Map<string, string[]>()
  for (const { path } of input.existing) {
    const note = notePathParts(path)
    if (!note) continue
    const key = `${note.root}${note.id}`
    copiesOf.set(key, [...(copiesOf.get(key) ?? []), path])
  }
  // At 5 requests a second, one sync reads notes for about 5 minutes.
  let readsLeft = 1_500
  // The notes that had no summary in the last sync have their own limit, so
  // that they do not use the reads of the other notes.
  let emptyReadsLeft = 100
  // Each folder that comes later keeps one read, for its oldest note.
  let foldersLeft = input.folders
  let failuresInARow = 0
  const result = {
    problem: null as GranolaSyncProblem | null,
    copies: [] as string[],
  }

  /** The answers of this sync: a note can be in more than one folder. */
  const answers = new Map<string, GranolaNote | null>()

  /** The file, `gone`, `empty`, or `waiting` when ctxpipe cannot read the note now. */
  async function readNote(
    folder: { id: string; name: string },
    listed: GranolaListedNote,
  ): Promise<GitFileChange | "gone" | "empty" | "waiting"> {
    try {
      let note = answers.get(listed.id)
      if (note === undefined) {
        if (readsLeft <= foldersLeft || failuresInARow >= 5) return "waiting"
        readsLeft -= 1
        note = await getGranolaNote(input.apiKey, listed.id)
        failuresInARow = 0
        answers.set(listed.id, note)
      }
      // The note can leave the folder between the list and this read.
      if (!note?.folderIds.includes(folder.id)) return "gone"
      // It has nothing to copy, and its title must not show.
      if (!note.summary.trim()) return "empty"
      return granolaNoteFile(folder, note)
    } catch (error) {
      if (error instanceof GranolaUnauthorizedError) throw error
      if (error instanceof GranolaStatusError && error.status === 403) {
        // Each other note gives the same answer: do not ask again.
        readsLeft = 0
        emptyReadsLeft = 0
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
    foldersLeft -= 1
    const files: GitFileChange[] = []
    const preserve: string[] = []
    const copyHash = (path: string, sha: string, listed: GranolaListedNote) =>
      createHash("sha256")
        .update(
          JSON.stringify([
            // The file format. Raise it when the text of a note file changes:
            // each note is read again.
            1,
            path,
            sha,
            listed.updatedAt,
            // Two titles can give the same path.
            listed.title,
            folder.name,
          ]),
        )
        .digest("hex")
        .slice(0, 16)
    /**
     * The oldest note of the first sync comes first: its copy keeps the start
     * of the folder when the other notes wait for a later day.
     */
    const start = firstSyncDay()
    const oldest = notes
      .filter((note) => note.createdAt.slice(0, 10) >= start)
      .at(-1)
    const ordered = oldest
      ? [oldest, ...notes.filter((note) => note !== oldest)]
      : notes
    for (const listed of ordered) {
      const path = granolaNotePath(folder.id, listed)
      const sha = shaOf.get(path)
      const current = sha && copyHash(path, sha, listed)
      if (current && input.before.has(current)) {
        preserve.push(path)
        result.copies.push(current)
        continue
      }
      const empty = copyHash(path, "", listed)
      if (input.before.has(empty)) {
        if (emptyReadsLeft <= 0) {
          result.copies.push(empty)
          continue
        }
        emptyReadsLeft -= 1
        readsLeft += 1
      }
      const note = await readNote(folder, listed)
      if (note === "gone") continue
      if (note === "empty") {
        result.copies.push(empty)
        continue
      }
      if (note === "waiting") {
        result.problem ??= "waiting"
        // The last copy stays, also when the note has a new title.
        preserve.push(
          ...(copiesOf.get(`${granolaFolderRoot(folder.id)}${listed.id}`) ??
            []),
        )
        continue
      }
      files.push(note)
      result.copies.push(copyHash(note.path, gitBlobSha(note.content), listed))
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
  fileFilter: (existing) => {
    const firstDays = firstNoteDays(existing)
    return (path) => {
      const note = notePathParts(path)
      return !note || note.day >= firstDays(note.root)
    }
  },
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
    // fails the full sync. A refused key or plan also shows on the card.
    let folders: Awaited<ReturnType<typeof listFolders>>
    try {
      folders = await listFolders({ apiKey, folderIds, existing })
    } catch (error) {
      const status = error instanceof GranolaStatusError ? error.status : null
      if (status === 401) await markGranolaConnectionRevoked(row)
      if (status === 403)
        await saveGranolaSyncResult({
          ...row,
          result: { syncProblem: "access" },
        })
      throw error
    }

    const reader = noteReader({
      apiKey,
      folders: folders.size,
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
    // An unreachable path stops its full source, also the folders that the key
    // can read. The files of a lost folder stay, and `syncStatus` names it.
    return { ...patch, unreachable: [] }
  },
  /**
   * A refused key or plan gives null here, and `syncStatus` shows it. A stored
   * `out_of_access` would stay after the reconnect, and the source would not
   * sync until the next projection. A source with one folder that the key can
   * read goes on, with the lost folders in its detail.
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
      if (!missing.length) return null
      const detail = missing.map(missingDetail).join("; ")
      return missing.length === scope.folders.length
        ? detail
        : { okDetail: detail }
    } catch (error) {
      const row = { orgId, connectionId, apiKeyEnc: connection.apiKeyEnc }
      const status = error instanceof GranolaStatusError ? error.status : null
      if (status === 401) await markGranolaConnectionRevoked(row)
      else if (status === 403)
        await saveGranolaSyncResult({
          ...row,
          result: { syncProblem: "access" },
        })
      // The next sync finds an outage. Here it must not stop the other sources
      // of the Workspace.
      else
        log.warn({
          step: "granola.sources.access",
          message: "Granola access check failed",
          connectionId,
          error: formatUnknownError(error),
        })
      return null
    }
  },
  async syncStatus({ orgId, connectionId, scope }) {
    const health = await getGranolaConnectionConfig(orgId, connectionId)
    const detail =
      health?.status === "revoked"
        ? "Granola does not accept the API key of this connection any more. Reconnect Granola on the Connectors page."
        : health?.syncProblem === "access"
          ? GRANOLA_PROBLEMS.access
          : scope.folders
              .flatMap((id) => {
                const lost = health?.sourceSync?.failures[`folder:${id}`]
                return lost && lost.tries >= SOURCE_ITEM_MAX_TRIES
                  ? [lost.detail]
                  : []
              })
              .join("; ")
    return detail ? { status: "out_of_access" as const, detail } : null
  },
}
