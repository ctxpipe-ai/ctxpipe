import { createHash } from "node:crypto"

import type { Env } from "../../config/env.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { GoogleDriveSourceScope } from "../../domain/workspace-sources/providers/google-drive.js"
import {
  SOURCE_ITEM_MAX_TRIES,
  type SourceItem,
  syncSourceItems,
} from "../../domain/workspace-sources/sync-items.js"
import { mapWithConcurrency } from "../../lib/mapWithConcurrency.js"
import {
  type GoogleDriveConnection,
  getGoogleDriveConnection,
  getGoogleDriveConnectionConfig,
} from "../../models/google-drive-connector.js"
import { createConnectorAssetBytePool } from "../connectors/assets.js"
import { withGoogleDriveToken } from "./access.js"
import {
  exportGoogleDriveFile,
  GoogleDriveApiError,
  type GoogleDriveFile,
  getGoogleDriveFile,
} from "./client.js"
import { googleDriveFileChanges, googleDriveFileRoot } from "./converter.js"
import { GoogleDriveRevokedError, googleDriveApp } from "./oauth.js"

const RECONNECT_DETAIL =
  "Google does not accept the ctxpipe access any more. Reconnect Google Drive on the Connectors page."

/**
 * The key of the failure count of a file. The logs show it, so it does not
 * hold the file id: the id opens a file that its owner shares by link.
 */
const failureKey = (fileId: string) =>
  `file:${createHash("sha256").update(fileId).digest("hex").slice(0, 16)}`

type Item = SourceItem & { id: string; title: string }

const items = (scopes: readonly GoogleDriveSourceScope[]): Item[] => [
  ...new Map(
    scopes
      .flatMap((scope) => scope.files)
      .map((file) => {
        const root = googleDriveFileRoot(file)
        return [root, { ...file, root, key: failureKey(file.id) }] as const
      }),
  ).values(),
]

/** The files of a scope that failed in too many sync cycles, with the reason. */
const lostFiles = (
  config: Pick<GoogleDriveConnection, "sourceSync">,
  scope: GoogleDriveSourceScope,
): string[] =>
  scope.files.flatMap(({ id }) => {
    const failure = config.sourceSync?.failures[failureKey(id)]
    return failure && failure.tries >= SOURCE_ITEM_MAX_TRIES
      ? [failure.detail]
      : []
  })

async function loadConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<GoogleDriveConnection> {
  const connection = await getGoogleDriveConnection(orgId, connectionId, env)
  if (!connection) throw new Error("The Google Drive connection does not exist")
  return connection
}

/**
 * One selected file, or why ctxpipe does not read it. Google gives the access
 * to a file to the app and the person, not to an organization. So a file that
 * the same person picked for another organization is refused here.
 */
async function readFile(
  connection: GoogleDriveConnection,
  env: Env,
  item: Pick<Item, "id" | "title">,
): Promise<GoogleDriveFile | { missing: string }> {
  const file = connection.pickedFiles.some((picked) => picked.id === item.id)
    ? await withGoogleDriveToken(connection, env, (token) =>
        getGoogleDriveFile(token, item.id),
      )
    : { missing: "nobody picked it for this connection" }
  return "missing" in file
    ? {
        missing: `Google Drive file "${item.title}": ${file.missing}. Pick it again, or remove it from the source.`,
      }
    : file
}

/**
 * The Google Drive adapter of the Workspace sources sync (ADR-086). Each sync
 * reads each picked file and writes its text and its images under
 * `google-drive/files/`.
 */
export const googleDriveSourceAdapter: SourceAdapter<GoogleDriveSourceScope> = {
  provider: "google-drive",
  managedPaths: (scope) => items([scope]).map((item) => item.root),
  async fetch({ orgId, connectionId, scopes, env, existing, countFailures }) {
    const all = items(scopes)
    const connection = await loadConnection(orgId, connectionId, env)
    // A revoked connection keeps every file until a reconnect.
    if (connection.status === "revoked")
      return { files: [], keepPaths: all.map((item) => item.root) }
    const assetPool = createConnectorAssetBytePool()
    // A file fails with a rate limit only after all its tries. The next files
    // would wait as long, so they stay as they are until the next sync.
    let isRateLimited = false
    let chars = 0
    const read = async (item: Item) => {
      try {
        const file = await readFile(connection, env, item)
        if ("missing" in file) return file
        const text = await withGoogleDriveToken(connection, env, (token) =>
          exportGoogleDriveFile(token, file),
        )
        const files = googleDriveFileChanges({ file, text, assetPool })
        chars += files[0]?.content?.length ?? 0
        // 200 files of the longest text. It bounds the memory of the worker.
        return chars > 100_000_000
          ? {
              missing: `Google Drive file "${item.title}": the picked files of this connection have too much text together. Remove files from the source.`,
            }
          : { files }
      } catch (error) {
        isRateLimited =
          error instanceof GoogleDriveApiError && error.isRateLimit
        throw error
      }
    }
    // Two sources can give one file two titles, and so two folders. Google
    // gets one request for it, and both folders share one text.
    const reads = new Map<string, ReturnType<typeof read>>()
    const { unreachable: _unreachable, ...result } = await syncSourceItems({
      provider: "google-drive",
      orgId,
      connectionId,
      items: all,
      skip: () => isRateLimited,
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      read: async (item) => {
        const pending = reads.get(item.id) ?? read(item)
        reads.set(item.id, pending)
        const result = await pending
        return "missing" in result
          ? result
          : {
              files: result.files.map((file) => ({
                ...file,
                path: `${item.root}${file.path}`,
              })),
            }
      },
      isRevoked: (error) => error instanceof GoogleDriveRevokedError,
      // `withGoogleDriveToken` marked the row before it threw the error.
      markRevoked: async () => {},
    })
    // One lost file must not stop the sync of the others, so the source stays
    // `ok`, and `syncStatus` shows the problem.
    return result
  },
  async checkAccess({ orgId, connectionId, scope, env }) {
    const connection = await loadConnection(orgId, connectionId, env)
    if (connection.status === "revoked") return RECONNECT_DETAIL
    // The source stays `ok`, so that it syncs when the settings are back.
    if (!googleDriveApp(env))
      return {
        okDetail:
          "The operator of this ctxpipe deployment removed the Google Drive settings, so the files do not sync.",
      }
    // A request fails only after all its tries. The next files would wait as
    // long, so they are not asked for any more.
    let isDown = false
    try {
      const problems = await mapWithConcurrency(
        scope.files,
        5,
        async (file) => {
          try {
            if (!isDown) {
              const read = await readFile(connection, env, file)
              return "missing" in read ? [read.missing] : []
            }
          } catch (error) {
            if (error instanceof GoogleDriveRevokedError) throw error
            isDown = true
          }
          // During an outage, a failure that the sync recorded still shows.
          return lostFiles(connection, { files: [file] })
        },
      )
      const lost = problems.flat()
      const detail = lost.join(" ")
      if (!detail) return null
      return lost.length < scope.files.length ? { okDetail: detail } : detail
    } catch (error) {
      if (error instanceof GoogleDriveRevokedError) return RECONNECT_DETAIL
      throw error
    }
  },
  async syncStatus({ orgId, connectionId, scope }) {
    const config = await getGoogleDriveConnectionConfig(orgId, connectionId)
    if (!config) return null
    const detail =
      config.status === "revoked"
        ? RECONNECT_DETAIL
        : lostFiles(config, scope).join(" ")
    return detail ? { status: "out_of_access" as const, detail } : null
  },
}
