import type { Env } from "../../config/env.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { GoogleDriveSourceScope } from "../../domain/workspace-sources/providers/google-drive.js"
import {
  type SourceItem,
  syncSourceItems,
} from "../../domain/workspace-sources/sync-items.js"
import { mapWithConcurrency } from "../../lib/mapWithConcurrency.js"
import {
  type GoogleDriveConnection,
  getGoogleDriveConnection,
  getGoogleDriveConnectionStatus,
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
import { GoogleDriveRevokedError } from "./oauth.js"

const RECONNECT_DETAIL =
  "Google does not accept the ctxpipe access any more. Reconnect Google Drive on the Connectors page."

type Item = SourceItem & { id: string; title: string }

const items = (scopes: readonly GoogleDriveSourceScope[]): Item[] => [
  ...new Map(
    scopes
      .flatMap((scope) => scope.files)
      .map((file) => {
        const root = googleDriveFileRoot(file)
        return [root, { ...file, root, key: `file:${file.id}` }] as const
      }),
  ).values(),
]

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
    return syncSourceItems({
      provider: "google-drive",
      orgId,
      connectionId,
      items: all,
      skip: () => isRateLimited,
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      read: async (item) => {
        try {
          const file = await readFile(connection, env, item)
          if ("missing" in file) return file
          const text = await withGoogleDriveToken(connection, env, (token) =>
            exportGoogleDriveFile(token, file),
          )
          return {
            files: googleDriveFileChanges({
              root: item.root,
              file,
              text,
              assetPool,
            }),
          }
        } catch (error) {
          isRateLimited =
            error instanceof GoogleDriveApiError && error.isRateLimit
          throw error
        }
      },
      isRevoked: (error) => error instanceof GoogleDriveRevokedError,
      // `withGoogleDriveToken` marked the row before it threw the error.
      markRevoked: async () => {},
    })
  },
  async checkAccess({ orgId, connectionId, scope, env }) {
    const connection = await loadConnection(orgId, connectionId, env)
    try {
      const files = await mapWithConcurrency(scope.files, 5, (file) =>
        readFile(connection, env, file),
      )
      const problems = files.flatMap((file) =>
        "missing" in file ? [file.missing] : [],
      )
      return problems.length ? problems.join(" ") : null
    } catch (error) {
      if (error instanceof GoogleDriveRevokedError) return RECONNECT_DETAIL
      throw error
    }
  },
  async syncStatus({ orgId, connectionId }) {
    const status = await getGoogleDriveConnectionStatus(orgId, connectionId)
    return status === "revoked"
      ? { status: "out_of_access" as const, detail: RECONNECT_DETAIL }
      : null
  },
}
