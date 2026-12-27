import { createHash } from "node:crypto"

import { formatUnknownError } from "../../db/transientDbRetry.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { IncidentIoSourceScope } from "../../domain/workspace-sources/providers/incident-io.js"
import { gitBlobSha } from "../../domain/workspace-sources/stamp-sources.js"
import { syncSourceItems } from "../../domain/workspace-sources/sync-items.js"
import type { IncidentIoSyncProblem } from "../../lib/connection-config.js"
import {
  getIncidentIoConnection,
  getIncidentIoConnectionConfig,
  markIncidentIoConnectionRevoked,
  saveIncidentIoSyncResult,
} from "../../models/incident-io-connector.js"
import { getLogger } from "../../observability/logger.js"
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

/** A hash of the version of a post-mortem and of the git blob of its copy. */
function copyHash(
  { incident, postmortems }: IncidentIoIncidentForMirror,
  blobSha: string,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        blobSha,
        incident.updatedAt,
        ...postmortems.map((document) => [document.id, document.updatedAt]),
      ]),
    )
    .digest("hex")
    .slice(0, 16)
}

/**
 * The reader of one severity in one sync. The first call reads the lists of
 * all severities, so a list that fails stops the sync before a slow
 * post-mortem read. An incident adds no request, except for a new or changed
 * post-mortem.
 */
function severityReader(input: {
  apiKey: string
  severityIds: readonly string[]
  existing: ReadonlyArray<{ path: string; sha: string | null }>
  /** The hash of each post-mortem that the last sync had, by incident id. */
  before: Readonly<Record<string, string>>
}) {
  const { apiKey, existing } = input
  const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000)
  // Null for a path that is not the same in each Workspace that owns it.
  const shaOf = new Map(existing.map((file) => [file.path, file.sha]))
  const catalog = once(() => listIncidentIoCatalog(apiKey))
  const teams = once(() => listIncidentIoTeams(apiKey))
  const lists = once(async () => {
    const known = new Set(
      (await listIncidentIoSeverities(apiKey)).map(({ id }) => id),
    )
    const followUps = await listIncidentIoFollowUps({ apiKey, since })
    const postmortems = await listIncidentIoPostmortems({ apiKey, since })
    // The incidents come last: an incident that is public here was public
    // when incident.io gave its follow-ups.
    const incidents = new Map<string, IncidentIoIncident[]>()
    for (const severityId of input.severityIds)
      if (known.has(severityId))
        incidents.set(
          severityId,
          await listIncidentIoIncidents({ apiKey, severityId, since }),
        )
    return { followUps, postmortems, incidents }
  })
  // incident.io allows 60 content reads a minute, so one sync reads at most
  // 300 (about 5 minutes). The other post-mortems wait for the next sync.
  let contentReads = 300
  let failuresInARow = 0
  const result = {
    problem: null as IncidentIoSyncProblem | null,
    postmortems: {} as Record<string, string>,
    /** The references of the incidents whose post-mortem waits. */
    waiting: new Set<string>(),
  }

  async function catalogOf(
    incident: IncidentIoIncident,
  ): Promise<IncidentIoCatalogEntry[]> {
    const ids = new Set(incident.catalogEntryIds)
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
      if (contentReads <= 0 || failuresInARow >= 5) return null
      contentReads -= 1
      try {
        documents.push({
          ...document,
          markdown: await getIncidentIoPostmortemContent({
            apiKey,
            documentId: document.id,
          }),
        })
        failuresInARow = 0
      } catch (error) {
        if (error instanceof IncidentIoUnauthorizedError) throw error
        const status =
          error instanceof IncidentIoStatusError ? error.status : null
        if (status === 402 || status === 403) {
          // Each other document gives the same answer: do not ask again.
          contentReads = 0
          result.problem =
            status === 402 ? "postmortem_credits" : "postmortem_permission"
        } else {
          // A 404 is about one document. It must not stop the others.
          if (status !== 404) failuresInARow += 1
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

  async function read(severityId: string) {
    const { followUps, postmortems, incidents } = await lists()
    const listed = incidents.get(severityId)
    if (!listed) return { missing: missingDetail(severityId) }
    const mirrors: Array<{
      mirror: IncidentIoIncidentForMirror
      postmortem: GitFileChange | "none" | "unchanged" | "waiting"
    }> = []
    for (const incident of listed) {
      const mirror: IncidentIoIncidentForMirror = {
        incident,
        followUps: followUps.get(incident.id) ?? [],
        postmortems: postmortems.get(incident.id) ?? [],
        catalog: await catalogOf(incident),
      }
      const sha = shaOf.get(incidentIoPostmortemPath(incident))
      mirrors.push({
        mirror,
        postmortem: !mirror.postmortems.some((document) => document.inApp)
          ? "none"
          : sha && input.before[incident.id] === copyHash(mirror, sha)
            ? "unchanged"
            : ((await postmortemOf(mirror)) ?? "waiting"),
      })
    }
    // An incident can become private before the read of its post-mortem. The
    // text is safe only when the incident is still public after the read. A
    // refused read can also mean that the incident became private.
    const isPublic = mirrors.some(
      ({ postmortem }) =>
        typeof postmortem === "object" || postmortem === "waiting",
    )
      ? new Set(
          (await listIncidentIoIncidents({ apiKey, severityId, since })).map(
            ({ id }) => id,
          ),
        )
      : null
    const files: GitFileChange[] = []
    const preserve: string[] = []
    for (const { mirror, postmortem } of mirrors) {
      const { incident } = mirror
      if (isPublic && !isPublic.has(incident.id)) continue
      const path = incidentIoPostmortemPath(incident)
      const written = typeof postmortem === "object"
      if (written) files.push(postmortem)
      else if (postmortem !== "none") preserve.push(path)
      if (postmortem === "waiting") result.waiting.add(incident.reference)
      const sha = written
        ? gitBlobSha(postmortem.content)
        : postmortem === "unchanged" && shaOf.get(path)
      if (sha) result.postmortems[incident.id] = copyHash(mirror, sha)
      files.push(
        incidentIoIncidentFile(mirror, {
          state: postmortem === "waiting" ? "waiting" : "copied",
          hasFile: written || Boolean(shaOf.get(path)),
        }),
      )
    }
    return { files, preserve }
  }
  return { read, result }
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
    const reader = severityReader({
      apiKey: connection.apiKey,
      severityIds,
      existing,
      before: connection.postmortems ?? {},
    })
    const save = (
      result: Parameters<typeof saveIncidentIoSyncResult>[0]["result"],
    ) =>
      saveIncidentIoSyncResult({
        orgId,
        connectionId,
        apiKeyEnc: connection.apiKeyEnc,
        result,
      })
    let failure: unknown
    const patch = await syncSourceItems({
      provider: "incident-io",
      orgId,
      connectionId,
      items: severityIds.map((severityId) => ({
        severityId,
        key: `severity:${severityId}`,
        root: incidentIoSeverityRoot(severityId),
      })),
      skip: () => failure !== undefined,
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      read: async ({ severityId }) => {
        try {
          return await reader.read(severityId)
        } catch (error) {
          failure = error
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
    // A read that failed fails the full sync. An incident can move between
    // severities, so the patch of the others could delete its only copy. A
    // refused key or permission has its own status, and a retry does not help.
    if (failure !== undefined) {
      const status =
        failure instanceof IncidentIoStatusError ? failure.status : null
      if (status !== 401 && status !== 403) throw failure
      if (status === 403) await save({ syncProblem: "permission" })
      return { files: [], keepPaths: severityIds.map(incidentIoSeverityRoot) }
    }
    const { problem, postmortems, waiting } = reader.result
    await save({ syncProblem: problem, postmortems })
    return {
      ...patch,
      // The last copy stays in the folder of the earlier severity until
      // ctxpipe can read the post-mortem again.
      deletePaths: patch.deletePaths?.filter(
        (path) =>
          ![...waiting].some((reference) =>
            path.endsWith(`/${reference}.post-mortem.md`),
          ),
      ),
    }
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
    const health = await getIncidentIoConnectionConfig(orgId, connectionId)
    const detail =
      health?.status === "revoked"
        ? "incident.io does not accept the API key of this connection any more. Reconnect incident.io on the Connectors page."
        : health?.syncProblem && INCIDENT_IO_PROBLEMS[health.syncProblem]
    return detail ? { status: "out_of_access" as const, detail } : null
  },
}
