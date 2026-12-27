import { formatUnknownError } from "../../db/transientDbRetry.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { IncidentIoSourceScope } from "../../domain/workspace-sources/providers/incident-io.js"
import { syncSourceItems } from "../../domain/workspace-sources/sync-items.js"
import type { IncidentIoSyncProblem } from "../../lib/connection-config.js"
import {
  getIncidentIoConnection,
  getIncidentIoConnectionHealth,
  markIncidentIoConnectionRevoked,
  saveIncidentIoSyncProblem,
} from "../../models/incident-io-connector.js"
import { getLogger } from "../../observability/logger.js"
import { withoutUnchanged } from "../connectors/assets.js"
import type { GitFileChange } from "../git/file-change.js"
import {
  getIncidentIoPostmortemContent,
  IncidentIoStatusError,
  IncidentIoUnauthorizedError,
  listIncidentIoCatalog,
  listIncidentIoFollowUps,
  listIncidentIoIncidents,
  listIncidentIoPostmortems,
  listIncidentIoSeverities,
  listIncidentIoTeams,
} from "./client.js"
import {
  type IncidentIoCatalogEntry,
  type IncidentIoIncident,
  type IncidentIoIncidentForMirror,
  incidentIoIncidentFile,
  incidentIoPostmortemFile,
  incidentIoPostmortemPath,
  incidentIoSeverityRoot,
} from "./converter.js"

const RECONNECT_DETAIL =
  "incident.io does not accept the API key of this connection any more. Reconnect incident.io on the Connectors page."

/** The text of a sync problem that does not stop the connection. */
export const INCIDENT_IO_PROBLEMS: Record<IncidentIoSyncProblem, string> = {
  permission:
    "The incident.io API key lost a permission. Give it View data and View catalog, or reconnect with a new key. The last copy stays.",
  postmortem_permission:
    "The incident.io API key cannot read post-mortem content. Incidents and follow-ups still sync, and the last copy of each post-mortem stays.",
  postmortem_credits:
    "incident.io has no credits left to give post-mortem content. Incidents and follow-ups still sync, and the last copy of each post-mortem stays.",
}

const missingDetail = (severityId: string) =>
  `incident.io severity ${severityId} does not exist. Remove it from the source.`

/** Run `read` at the first call, and give the same result to each later call. */
function once<T>(read: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined
  return () => (result ??= read())
}

/**
 * The reads of one sync. Each list that all severities share is one read for
 * the sync, and an incident adds no request, except for a post-mortem that
 * changed.
 */
function syncReads(input: {
  apiKey: string
  existing: ReadonlyArray<{ path: string; sha: string | null }>
  onProblem: (problem: IncidentIoSyncProblem) => void
}) {
  const { apiKey, existing } = input
  const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000)
  const existingPaths = new Set(existing.map((file) => file.path))
  const severities = once(() => listIncidentIoSeverities(apiKey))
  const followUps = once(() => listIncidentIoFollowUps({ apiKey, since }))
  const postmortems = once(() => listIncidentIoPostmortems({ apiKey, since }))
  const catalog = once(() => listIncidentIoCatalog(apiKey))
  const teams = once(() => listIncidentIoTeams(apiKey))
  // incident.io allows 60 content reads a minute, so one sync reads at most
  // 300 (about 5 minutes). The other post-mortems wait for the next sync.
  let contentReads = 300
  let contentFailures = 0

  async function catalogOf(
    incident: IncidentIoIncident,
  ): Promise<IncidentIoCatalogEntry[]> {
    const ids = new Set(incident.catalogEntryIds)
    if (incident.teamIds.length)
      for (const teamId of incident.teamIds) {
        const entryId = (await teams()).get(teamId)
        if (entryId) ids.add(entryId)
      }
    if (!ids.size) return []
    const entries = await catalog()
    return [...ids].flatMap((id) => entries.get(id) ?? [])
  }

  /** The post-mortem file, or null when ctxpipe cannot read the content now. */
  async function postmortemOf(
    mirror: IncidentIoIncidentForMirror,
  ): Promise<GitFileChange | null> {
    const documents = []
    for (const document of mirror.postmortems) {
      if (!document.inApp) continue
      if (contentReads <= 0 || contentFailures >= 5) return null
      contentReads -= 1
      try {
        documents.push({
          ...document,
          markdown: await getIncidentIoPostmortemContent({
            apiKey,
            documentId: document.id,
          }),
        })
      } catch (error) {
        if (error instanceof IncidentIoUnauthorizedError) throw error
        const status =
          error instanceof IncidentIoStatusError ? error.status : null
        if (status === 402 || status === 403) {
          // Each other document gives the same answer: do not ask again.
          contentReads = 0
          input.onProblem(
            status === 402 ? "postmortem_credits" : "postmortem_permission",
          )
        } else {
          contentFailures += 1
          getLogger().warn("incident.io post-mortem read failed", {
            step: "incident-io.sources.postmortem",
            error: formatUnknownError(error),
          })
        }
        return null
      }
    }
    return incidentIoPostmortemFile({ incident: mirror.incident, documents })
  }

  return {
    async severity(severityId: string) {
      if (!(await severities()).some((severity) => severity.id === severityId))
        return { missing: missingDetail(severityId) }
      const files: GitFileChange[] = []
      const preserve: string[] = []
      const incidents = await listIncidentIoIncidents({
        apiKey,
        severityId,
        since,
        limit: 500,
      })
      for (const incident of incidents) {
        const mirror: IncidentIoIncidentForMirror = {
          incident,
          followUps: (await followUps()).get(incident.id) ?? [],
          postmortems: (await postmortems()).get(incident.id) ?? [],
          catalog: await catalogOf(incident),
        }
        const copied = incidentIoIncidentFile(mirror, {
          state: "copied",
          hasFile: true,
        })
        const path = incidentIoPostmortemPath(incident)
        if (!mirror.postmortems.some((document) => document.inApp)) {
          files.push(copied)
          continue
        }
        const hasFile = existingPaths.has(path)
        if (hasFile && !withoutUnchanged([copied], existing).length) {
          files.push(copied)
          preserve.push(path)
          continue
        }
        const postmortem = await postmortemOf(mirror)
        if (postmortem) files.push(copied, postmortem)
        else {
          files.push(
            incidentIoIncidentFile(mirror, { state: "waiting", hasFile }),
          )
          preserve.push(path)
        }
      }
      return { files, preserve }
    },
  }
}

/**
 * The incident.io adapter of the Workspace sources sync (ADR-088). Each sync
 * reads the public incidents of each selected severity from the last 90 days,
 * with their follow-ups, and writes them under `incident-io/`. An incident
 * that became private, or left the severity, goes away in the same commit.
 */
export const incidentIoSourceAdapter: SourceAdapter<IncidentIoSourceScope> = {
  provider: "incident-io",
  managedPaths: (scope) => scope.severities.map(incidentIoSeverityRoot),
  async fetch({
    orgId,
    connectionId,
    scopes,
    env,
    existing = [],
    countFailures,
  }) {
    const severityIds = [
      ...new Set(scopes.flatMap((scope) => scope.severities)),
    ]
    const connection = await getIncidentIoConnection(orgId, connectionId, env)
    if (!connection)
      throw new Error("The incident.io connection does not exist")
    // A revoked connection keeps every file until a reconnect.
    if (connection.status === "revoked")
      return { files: [], keepPaths: severityIds.map(incidentIoSeverityRoot) }
    const found: { problem: IncidentIoSyncProblem | null } = { problem: null }
    const reads = syncReads({
      apiKey: connection.apiKey,
      existing,
      onProblem: (problem) => {
        found.problem ??= problem
      },
    })
    const result = await syncSourceItems({
      provider: "incident-io",
      orgId,
      connectionId,
      items: severityIds.map((severityId) => ({
        severityId,
        key: `severity:${severityId}`,
        root: incidentIoSeverityRoot(severityId),
      })),
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      read: async ({ severityId }) => {
        try {
          return await reads.severity(severityId)
        } catch (error) {
          if (error instanceof IncidentIoStatusError && error.status === 403)
            found.problem = "permission"
          throw error
        }
      },
      isRevoked: (error) => error instanceof IncidentIoUnauthorizedError,
      markRevoked: () =>
        markIncidentIoConnectionRevoked({
          orgId,
          connectionId,
          apiKeyEnc: connection.apiKeyEnc,
        }),
    })
    if (found.problem !== connection.syncProblem)
      await saveIncidentIoSyncProblem({
        orgId,
        connectionId,
        apiKeyEnc: connection.apiKeyEnc,
        problem: found.problem,
      })
    return result
  },
  /**
   * A refused key gives null here, and `syncStatus` shows it. A stored
   * `out_of_access` would stay after the reconnect, and the source would not
   * sync until the next projection.
   */
  async checkAccess({ orgId, connectionId, scope, env }) {
    const connection = await getIncidentIoConnection(orgId, connectionId, env)
    if (!connection)
      throw new Error("The incident.io connection does not exist")
    if (connection.status === "revoked") return null
    try {
      const known = new Set(
        (await listIncidentIoSeverities(connection.apiKey)).map(({ id }) => id),
      )
      const missing = scope.severities.filter((id) => !known.has(id))
      return missing.length ? missing.map(missingDetail).join("; ") : null
    } catch (error) {
      if (!(error instanceof IncidentIoUnauthorizedError)) throw error
      await markIncidentIoConnectionRevoked({
        orgId,
        connectionId,
        apiKeyEnc: connection.apiKeyEnc,
      })
      return null
    }
  },
  async syncStatus({ orgId, connectionId }) {
    const health = await getIncidentIoConnectionHealth(orgId, connectionId)
    const detail =
      health?.status === "revoked"
        ? RECONNECT_DETAIL
        : health?.syncProblem && INCIDENT_IO_PROBLEMS[health.syncProblem]
    return detail ? { status: "out_of_access" as const, detail } : null
  },
}
