import { and, eq } from "drizzle-orm"
import { z } from "zod"

import type { Env } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import {
  CONNECTION_TYPE_PAGERDUTY,
  connections,
} from "../../db/schema/connections.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { PagerdutySourceScope } from "../../domain/workspace-sources/providers/pagerduty.js"
import {
  SOURCE_ITEM_MAX_TRIES,
  sourceItemsStatus,
  staleSourcePaths,
  syncSourceItems,
} from "../../domain/workspace-sources/sync-items.js"
import {
  parsePagerdutyConnectionStored,
  type SourceSyncState,
} from "../../lib/connection-config.js"
import {
  getPagerdutyConnectionByConnectionId,
  type PagerdutyConnection,
  recordPagerdutyOAuthRevocation,
} from "../../models/pagerduty-connector.js"
import {
  createConnectorAssetBudget,
  createConnectorAssetBytePool,
  withoutUnchanged,
} from "../connectors/assets.js"
import type { GitFileChange } from "../git/file-change.js"
import {
  getPagerdutyIncident,
  getPagerdutyService,
  isPagerdutyAuthorizationRevokedError,
  listPagerdutyIncidentIdsForService,
} from "./client.js"
import {
  pagerdutyManagedPathsForIncidentId,
  pagerdutyServiceIncidentsRoot,
} from "./converter.js"
import { capturePagerdutyIncidentAssets } from "./sync-assets.js"
import { resolveFreshAccessToken } from "./sync.js"

/** The webhook event that the PagerDuty route fans out to sources. */
const pagerdutySourceEventSchema = z.object({
  incidentId: z.string().min(1),
  serviceId: z.string().min(1),
})
export type PagerdutySourceEvent = z.infer<typeof pagerdutySourceEventSchema>

/** The text that a source of a revoked PagerDuty connection shows. */
const RECONNECT_DETAIL =
  "PagerDuty does not accept the ctxpipe access any more. Reconnect PagerDuty on the Connectors page."

const failureKey = (serviceId: string) => `service:${serviceId}`

function missingDetail(serviceId: string, reason: "not_found" | "forbidden") {
  return reason === "not_found"
    ? `PagerDuty service ${serviceId} does not exist. Remove it from the source.`
    : `ctxpipe cannot read PagerDuty service ${serviceId}. Give the PagerDuty connection access to it, or remove it from the source.`
}

type ConnectionState =
  | {
      ready: true
      connection: PagerdutyConnection
      sourceSync: SourceSyncState
    }
  | { ready: false; revoked: boolean }

async function loadConnectionState(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<ConnectionState> {
  const connection = await getPagerdutyConnectionByConnectionId(
    orgId,
    connectionId,
    env,
  )
  if (!connection?.accessToken || connection.status !== "installed")
    return { ready: false, revoked: connection?.status === "revoked" }
  return {
    ready: true,
    connection,
    sourceSync: await loadSourceSync(orgId, connectionId),
  }
}

async function loadStoredConfig(orgId: string, connectionId: string) {
  const [row] = await withOrgDbContext(orgId, (db) =>
    db
      .select({ config: connections.config })
      .from(connections)
      .where(
        and(
          eq(connections.id, connectionId),
          eq(connections.type, CONNECTION_TYPE_PAGERDUTY),
        ),
      )
      .limit(1),
  )
  return row
    ? parsePagerdutyConnectionStored(row.config as Record<string, unknown>)
    : null
}

async function loadSourceSync(
  orgId: string,
  connectionId: string,
): Promise<SourceSyncState> {
  return (
    (await loadStoredConfig(orgId, connectionId))?.sourceSync ?? {
      failures: {},
    }
  )
}

/** Mark the connection revoked, so the card asks for a reconnect. */
async function markRevoked(
  orgId: string,
  connection: PagerdutyConnection,
  env: Env,
) {
  if (!connection.accessToken) return
  const expectedAccessToken = connection.accessToken
  await withOrgDbContext(orgId, () =>
    recordPagerdutyOAuthRevocation({
      orgId,
      connectionId: connection.id,
      env,
      expectedAccessToken,
    }),
  )
}

/** Capture one incident into the folder of its service. */
async function captureIncident(input: {
  incident: Exclude<
    Awaited<ReturnType<typeof getPagerdutyIncident>>,
    "not_found"
  >
  bytePool?: ReturnType<typeof createConnectorAssetBytePool>
}) {
  const captured = await capturePagerdutyIncidentAssets({
    incident: input.incident,
    budget: createConnectorAssetBudget(),
    bytePool: input.bytePool,
    root: pagerdutyServiceIncidentsRoot(input.incident.serviceId),
  })
  return { files: captured.files, preserve: captured.preservePathPrefixes }
}

/**
 * The PagerDuty adapter of the Workspace sources sync (ADR-034, ADR-050). It
 * reuses the mirror capture (incident Markdown with alerts folded in, the
 * same caps) and writes each service under
 * `pagerduty/services/<serviceId>/incidents/`, because the sync frame gives
 * ownership by path prefix.
 */
export const pagerdutySourceAdapter: SourceAdapter<PagerdutySourceScope> = {
  provider: "pagerduty",
  managedPaths: (scope) => scope.services.map(pagerdutyServiceIncidentsRoot),
  async fetch({
    orgId,
    connectionId,
    scopes,
    env,
    event,
    existing,
    countFailures,
  }) {
    const serviceIds = [...new Set(scopes.flatMap((scope) => scope.services))]
    const roots = serviceIds.map(pagerdutyServiceIncidentsRoot)
    const existingPaths = (existing ?? []).map((file) => file.path)
    const parsedEvent = pagerdutySourceEventSchema.safeParse(event)
    // The files of the event incident in each source, also under the root of
    // its old service, so a service change moves the file.
    const prior = parsedEvent.success
      ? roots.flatMap((root) =>
          pagerdutyManagedPathsForIncidentId(
            existingPaths,
            parsedEvent.data.incidentId,
            root,
          ),
        )
      : []
    // An incident that no source has or selects: nothing to fetch.
    if (
      parsedEvent.success &&
      !prior.length &&
      !serviceIds.includes(parsedEvent.data.serviceId)
    )
      return { files: [], deletePaths: [] }
    const state = await loadConnectionState(orgId, connectionId, env)
    // A revoked connection keeps every file until a reconnect.
    if (!state.ready && state.revoked) return { files: [], keepPaths: roots }
    if (!state.ready)
      throw new Error("The PagerDuty connection is not ready for sync")
    const { connection } = state
    let accessToken: string
    try {
      accessToken = await resolveFreshAccessToken({ orgId, env, connection })
    } catch (error) {
      if (isPagerdutyAuthorizationRevokedError(error))
        return { files: [], keepPaths: roots }
      throw error
    }

    if (parsedEvent.success) {
      // One incident changed: a patch of its files only.
      const { incidentId } = parsedEvent.data
      let incident: Awaited<ReturnType<typeof getPagerdutyIncident>>
      try {
        incident = await getPagerdutyIncident({
          accessToken,
          region: connection.region,
          incidentId,
        })
      } catch (error) {
        if (isPagerdutyAuthorizationRevokedError(error)) {
          await markRevoked(orgId, connection, env)
          return { files: [], keepPaths: roots }
        }
        throw error
      }
      if (incident === "not_found" || !serviceIds.includes(incident.serviceId))
        return { files: [], deletePaths: prior }
      const capture = await captureIncident({ incident })
      return {
        files: withoutUnchanged(capture.files, existing ?? []),
        deletePaths: staleSourcePaths(prior, capture),
      }
    }

    // A full sync: each service on its own, so one failure skips only it.
    const bytePool = createConnectorAssetBytePool()
    return syncSourceItems({
      provider: "pagerduty",
      orgId,
      connectionId,
      items: serviceIds.map((serviceId) => ({
        serviceId,
        key: failureKey(serviceId),
        root: pagerdutyServiceIncidentsRoot(serviceId),
      })),
      sourceSync: state.sourceSync,
      countFailures,
      existing,
      read: async ({ serviceId }) => {
        const request = { accessToken, region: connection.region }
        const service = await getPagerdutyService({ ...request, serviceId })
        if (service === "not_found" || service === "forbidden")
          return { missing: missingDetail(serviceId, service) }
        const files: GitFileChange[] = []
        const preserve: string[] = []
        const incidentIds = await listPagerdutyIncidentIdsForService({
          ...request,
          serviceId,
        })
        for (const incidentId of incidentIds) {
          const incident = await getPagerdutyIncident({
            ...request,
            incidentId,
          })
          if (incident === "not_found" || incident.serviceId !== serviceId)
            continue
          const captured = await captureIncident({ incident, bytePool })
          files.push(...captured.files)
          preserve.push(...captured.preserve)
        }
        return { files, preserve }
      },
      isRevoked: isPagerdutyAuthorizationRevokedError,
      markRevoked: () => markRevoked(orgId, connection, env),
    })
  },
  async checkAccess({ orgId, connectionId, scope, env }) {
    const state = await loadConnectionState(orgId, connectionId, env)
    if (!state.ready)
      return state.revoked
        ? RECONNECT_DETAIL
        : "The PagerDuty connection is not ready"
    const { connection, sourceSync } = state
    let accessToken: string
    try {
      accessToken = await resolveFreshAccessToken({ orgId, env, connection })
    } catch (error) {
      if (isPagerdutyAuthorizationRevokedError(error)) return RECONNECT_DETAIL
      throw error
    }
    const problems: string[] = []
    for (const serviceId of scope.services) {
      try {
        const service = await getPagerdutyService({
          accessToken,
          region: connection.region,
          serviceId,
        })
        if (service === "not_found" || service === "forbidden")
          problems.push(missingDetail(serviceId, service))
      } catch (error) {
        if (isPagerdutyAuthorizationRevokedError(error)) {
          await markRevoked(orgId, connection, env)
          return RECONNECT_DETAIL
        }
        // During an outage, a failure that the sync recorded still shows.
        const recorded = sourceSync.failures[failureKey(serviceId)]
        if (recorded && recorded.tries >= SOURCE_ITEM_MAX_TRIES)
          problems.push(recorded.detail)
      }
    }
    return problems.length ? problems.join("; ") : null
  },
  syncStatus: ({ orgId, connectionId, scope }) =>
    sourceItemsStatus({
      provider: "pagerduty",
      orgId,
      connectionId,
      roots: scope.services.map(pagerdutyServiceIncidentsRoot),
      reconnectDetail: RECONNECT_DETAIL,
    }),
  /**
   * Each source takes an incident event: the incident can have moved from a
   * service of one source to a service of another. The fetch reads the
   * incident one time and patches only its files.
   */
  matchesEvent: ({ event }) =>
    pagerdutySourceEventSchema.safeParse(event).success,
}
