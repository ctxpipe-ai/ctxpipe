import type { Env } from "../../config/env.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { DatadogSourceScope } from "../../domain/workspace-sources/providers/datadog.js"
import {
  type SourceItem,
  SOURCE_ITEM_MAX_TRIES,
  syncSourceItems,
} from "../../domain/workspace-sources/sync-items.js"
import {
  type DatadogConnection,
  getDatadogConnection,
  getDatadogConnectionConfig,
  markDatadogConnectionRevoked,
} from "../../models/datadog-connector.js"
import type { GitFileChange } from "../git/file-change.js"
import {
  assertDatadogToken,
  DatadogForbiddenError,
  DatadogListTooLongError,
  DatadogRateLimitedError,
  DatadogUnauthorizedError,
  getDatadogNotebook,
  listDatadogMonitors,
  listDatadogServices,
  listDatadogSlos,
} from "./client.js"
import {
  datadogNotebookFile,
  datadogNotebookRoot,
  datadogServiceFiles,
  datadogServiceRoot,
  datadogTeamFiles,
  datadogTeamRoot,
} from "./converter.js"

const RECONNECT_DETAIL =
  "Datadog does not accept the access token of this connection any more. Reconnect Datadog on the Connectors page."

type Item = SourceItem &
  (
    | { kind: "team" | "service"; name: string }
    | { kind: "notebook"; id: number }
  )

/** One item for each folder: two scopes can name a team in another case. */
function items(scopes: readonly DatadogSourceScope[]): Item[] {
  const all = scopes.flatMap(({ teams, services, notebooks }): Item[] => [
    ...(teams ?? []).map((name) => ({
      kind: "team" as const,
      name,
      key: `team:${name.toLowerCase()}`,
      root: datadogTeamRoot(name),
    })),
    ...(services ?? []).map((name) => ({
      kind: "service" as const,
      name,
      key: `service:${name.toLowerCase()}`,
      root: datadogServiceRoot(name),
    })),
    ...(notebooks ?? []).map((id) => ({
      kind: "notebook" as const,
      id,
      key: `notebook:${id}`,
      root: datadogNotebookRoot(id),
    })),
  ])
  return [...new Map(all.map((item) => [item.root, item])).values()]
}

const label = (item: Item) =>
  item.kind === "notebook"
    ? `Datadog notebook ${item.id}`
    : `the Datadog ${item.kind} ${item.name}`

/**
 * The files of one item. Datadog filters by the tag or the name; the check
 * here keeps only an exact match, so that no content that nobody selected
 * goes into a file.
 */
async function readItem(
  connection: DatadogConnection,
  item: Item,
): Promise<GitFileChange[] | "not_found"> {
  if (item.kind === "notebook") {
    const notebook = await getDatadogNotebook(connection, item.id)
    return notebook === "not_found"
      ? notebook
      : [datadogNotebookFile(connection, notebook)]
  }
  const name = item.name.toLowerCase()
  const tag = `${item.kind}:${name}`
  const tagged = ({ tags }: { tags: string[] }) =>
    tags.some((other) => other.toLowerCase() === tag)
  const services = await listDatadogServices(
    connection,
    item.kind === "team" ? { owner: item.name } : { name: item.name },
  )
  const content = {
    origin: connection,
    services: services.filter((service) =>
      item.kind === "team"
        ? service.owners.some((owner) => owner.toLowerCase() === name)
        : service.name.toLowerCase() === name,
    ),
    monitors: (await listDatadogMonitors(connection, tag)).filter(tagged),
    slos: (await listDatadogSlos(connection, tag)).filter(tagged),
  }
  return item.kind === "team"
    ? datadogTeamFiles(item.name, content)
    : datadogServiceFiles(item.name, content)
}

/** Why an item cannot sync until a person changes something, or null. */
function permanentReason(error: unknown, item: Item): string | null {
  if (error instanceof DatadogForbiddenError)
    return `ctxpipe cannot read ${label(item)}. Give the access token the scope ${error.scope}, and give its owner access in Datadog.`
  if (error instanceof DatadogListTooLongError)
    return `${label(item)} has more than 32 MB of ${error.what}, which is more than one source item can sync. Select single services instead.`
  return null
}

const notFound = (item: Item) =>
  `${label(item)} does not exist. Remove it from the source.`

async function loadConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<DatadogConnection> {
  const connection = await getDatadogConnection(orgId, connectionId, env)
  if (!connection) throw new Error("The Datadog connection does not exist")
  return connection
}

/**
 * The Datadog adapter of the Workspace sources sync (ADR-087). Each sync
 * reads three lists for each team and service, and each notebook, and writes
 * the definitions. A definition that is gone loses its file in the same
 * commit. Datadog has no signed webhook, so the daily sync and "Sync now"
 * start each sync.
 */
export const datadogSourceAdapter: SourceAdapter<DatadogSourceScope> = {
  provider: "datadog",
  managedPaths: (scope) => items([scope]).map((item) => item.root),
  async fetch({ orgId, connectionId, scopes, env, existing, countFailures }) {
    const all = items(scopes)
    const connection = await loadConnection(orgId, connectionId, env)
    // A revoked connection keeps every file until a reconnect.
    if (connection.status === "revoked")
      return { files: [], keepPaths: all.map((item) => item.root) }

    // After Datadog limits one read for minutes, it limits the next ones too.
    let limited = false
    const failed: string[] = []
    const result = await syncSourceItems({
      provider: "datadog",
      orgId,
      connectionId,
      items: all,
      skip: () => limited,
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      read: async (item) => {
        try {
          const files = await readItem(connection, item)
          return files === "not_found" ? { missing: notFound(item) } : { files }
        } catch (error) {
          if (error instanceof DatadogRateLimitedError) limited = true
          const missing = permanentReason(error, item)
          if (missing) return { missing }
          if (!(error instanceof DatadogUnauthorizedError))
            failed.push(item.key)
          throw error
        }
      },
      isRevoked: (error) => error instanceof DatadogUnauthorizedError,
      markRevoked: () => markDatadogConnectionRevoked(connection),
    })
    return { ...result, failed }
  },
  async checkAccess({ orgId, connectionId, scope, env }) {
    const connection = await loadConnection(orgId, connectionId, env)
    if (connection.status === "revoked") return RECONNECT_DETAIL
    const problems: string[] = []
    try {
      await assertDatadogToken(connection)
      // A team or a service can be empty, so only a notebook can be missing.
      for (const item of items([{ notebooks: scope.notebooks }])) {
        if (item.kind !== "notebook") continue
        try {
          if ((await getDatadogNotebook(connection, item.id)) === "not_found")
            problems.push(notFound(item))
        } catch (error) {
          const reason = permanentReason(error, item)
          if (!reason) throw error
          problems.push(reason)
        }
      }
    } catch (error) {
      if (error instanceof DatadogUnauthorizedError) {
        await markDatadogConnectionRevoked(connection)
        return RECONNECT_DETAIL
      }
      // During an outage, the failures that the syncs recorded still show.
      for (const { key } of items([scope])) {
        const recorded = connection.sourceSync?.failures[key]
        if (recorded && recorded.tries >= SOURCE_ITEM_MAX_TRIES)
          problems.push(recorded.detail)
      }
    }
    return problems.length ? [...new Set(problems)].join("; ") : null
  },
  async syncStatus({ orgId, connectionId }) {
    return (await getDatadogConnectionConfig(orgId, connectionId))?.status ===
      "revoked"
      ? { status: "out_of_access" as const, detail: RECONNECT_DETAIL }
      : null
  },
}
