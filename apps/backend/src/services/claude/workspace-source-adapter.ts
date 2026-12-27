import type { Env } from "../../config/env.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { ClaudeSourceScope } from "../../domain/workspace-sources/providers/claude.js"
import {
  type SourceItem,
  syncSourceItems,
} from "../../domain/workspace-sources/sync-items.js"
import {
  type ClaudeConnection,
  getClaudeConnection,
  getClaudeConnectionConfig,
  markClaudeConnectionRevoked,
  saveClaudeArtifactState,
} from "../../models/claude-connector.js"
import {
  CLAUDE_CATALOG_PAGES,
  ClaudeApiOffError,
  ClaudeKeyError,
  listClaudeArtifacts,
} from "./client.js"
import { claudeArtifactRoot, claudeOrganizationRoot } from "./converter.js"
import { CLAUDE_SOURCE_MAX_SHARED, mirrorClaudeArtifacts } from "./mirror.js"

const RECONNECT_DETAIL =
  "Claude does not accept the key of this connection any more. Reconnect Claude on the Connectors page."

const API_OFF_DETAIL =
  "Claude refuses the list of artifacts. Check that the Compliance API is on for the organization."

const noArtifacts = (organization: string) =>
  `The Claude key gives no artifact of the organization ${organization}. Check that the key covers it.`

type Item = SourceItem & { organization: string; artifact: string | null }

function items(scopes: readonly ClaudeSourceScope[]): Item[] {
  const all = scopes.flatMap(({ organization, artifacts }): Item[] =>
    artifacts
      ? artifacts.map((artifact) => ({
          key: `artifact:${artifact}`,
          root: claudeArtifactRoot(organization, artifact),
          organization,
          artifact,
        }))
      : [
          {
            key: `organization:${organization}`,
            root: claudeOrganizationRoot(organization),
            organization,
            artifact: null,
          },
        ],
  )
  return [...new Map(all.map((item) => [item.root, item])).values()]
}

async function loadConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<ClaudeConnection> {
  const connection = await getClaudeConnection(orgId, connectionId, env)
  if (!connection) throw new Error("The Claude connection does not exist")
  return connection
}

/**
 * The Claude adapter of the Workspace sources sync (ADR-093). Each sync reads
 * the full list of artifacts, and the content of the new and changed ones. An
 * artifact that is not shared with its organization any more goes away in the
 * same commit.
 */
export const claudeSourceAdapter: SourceAdapter<ClaudeSourceScope> = {
  provider: "claude",
  managedPaths: (scope) => items([scope]).map((item) => item.root),
  async fetch({
    orgId,
    connectionId,
    scopes,
    env,
    existing = [],
    countFailures,
  }) {
    const all = items(scopes)
    const connection = await loadConnection(orgId, connectionId, env)
    // A revoked connection keeps every file until a reconnect.
    if (connection.status === "revoked")
      return { files: [], keepPaths: all.map((item) => item.root) }

    // An error of the list fails the run, and no file changes.
    const mirror = await mirrorClaudeArtifacts({
      connection,
      scopes,
      existing,
    }).catch((error: unknown) => {
      if (error instanceof ClaudeKeyError || error instanceof ClaudeApiOffError)
        return error
      throw error
    })
    const result = await syncSourceItems({
      provider: "claude",
      orgId,
      connectionId,
      items: all,
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      read: async ({ organization, artifact }) => {
        if (mirror instanceof ClaudeKeyError) throw mirror
        if (mirror instanceof ClaudeApiOffError)
          return { missing: API_OFF_DETAIL }
        // A key of another organization gives an empty list, and that must
        // not look like an organization that shares nothing.
        if (!mirror.organizations.has(organization))
          return { missing: noArtifacts(organization) }
        if (!artifact && mirror.tooMany.has(organization))
          return {
            missing: `The organization shares more than ${CLAUDE_SOURCE_MAX_SHARED} artifacts. Select artifacts by name in the source.`,
          }
        const read = mirror.artifacts.filter(
          (entry) =>
            entry.organization === organization &&
            (!artifact || entry.id === artifact),
        )
        return {
          files: read.flatMap((entry) => entry.file ?? []),
          preserve: read
            .filter((entry) => !entry.file)
            .map((entry) => claudeArtifactRoot(organization, entry.id)),
        }
      },
      isRevoked: (error) => error instanceof ClaudeKeyError,
      markRevoked: () => markClaudeConnectionRevoked(connection),
    })
    if (!(mirror instanceof Error))
      await saveClaudeArtifactState(connection, mirror.state)
    // One artifact can be in two sources: a full one, and a list.
    return "files" in result
      ? {
          ...result,
          files: [
            ...new Map(result.files.map((file) => [file.path, file])).values(),
          ],
        }
      : result
  },
  async checkAccess({ orgId, connectionId, scope, env }) {
    const connection = await loadConnection(orgId, connectionId, env)
    if (connection.status === "revoked") return RECONNECT_DETAIL
    try {
      const { organization, artifacts } = scope
      const list = await listClaudeArtifacts({
        apiKey: connection.apiKey,
        organizations: [organization],
        interactivePages: CLAUDE_CATALOG_PAGES,
      })
      // A list that is not complete proves nothing about a missing artifact.
      if (!list.complete) return null
      if (!list.organizations.has(organization))
        return noArtifacts(organization)
      const shared = new Set(
        list.pages.flatMap((page) => page.artifacts.map(({ id }) => id)),
      )
      const gone = artifacts?.filter((id) => !shared.has(id)) ?? []
      return gone.length
        ? {
            okDetail: `Not shared with the organization in Claude: ${gone.join(", ")}`,
          }
        : null
    } catch (error) {
      if (error instanceof ClaudeApiOffError) return API_OFF_DETAIL
      if (!(error instanceof ClaudeKeyError)) throw error
      await markClaudeConnectionRevoked(connection)
      return RECONNECT_DETAIL
    }
  },
  async syncStatus({ orgId, connectionId }) {
    const config = await getClaudeConnectionConfig(orgId, connectionId)
    return config?.status === "revoked"
      ? { status: "out_of_access" as const, detail: RECONNECT_DETAIL }
      : null
  },
}
