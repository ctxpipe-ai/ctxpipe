import { z } from "zod"

import type { Env } from "../../config/env.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { PlainSourceScope } from "../../domain/workspace-sources/providers/plain.js"
import {
  type SourceItem,
  sourceItemsStatus,
  syncSourceItems,
} from "../../domain/workspace-sources/sync-items.js"
import {
  getPlainConnection,
  markPlainConnectionRevoked,
  type PlainConnection,
} from "../../models/plain-connector.js"
import type { GitFileChange } from "../git/file-change.js"
import {
  listPlainHelpCenterArticles,
  listPlainHelpCenters,
  listPlainLabelThreads,
  listPlainLabelTypes,
  PlainUnauthorizedError,
} from "./client.js"
import {
  plainArticleFile,
  plainHelpCenterRoot,
  plainLabelRoot,
  plainThreadFile,
} from "./converter.js"

const RECONNECT_DETAIL =
  "Plain does not accept the API key of this connection any more. Reconnect Plain on the Connectors page."

/**
 * The event of the webhook target: thread activity. Help Center articles
 * have no Plain events, so this sync reads only labels.
 */
const plainThreadEventSchema = z.object({ kind: z.literal("threads") })
export type PlainThreadEvent = z.infer<typeof plainThreadEventSchema>

type Item = SourceItem & { kind: "helpCenter" | "label"; id: string }

const label = (item: Item) =>
  item.kind === "helpCenter"
    ? `Plain Help Center ${item.id}`
    : `Plain label ${item.id}`

function items(scopes: readonly PlainSourceScope[]): Item[] {
  const unique = (values: string[]) => [...new Set(values)]
  return [
    ...unique(scopes.flatMap((scope) => scope.helpCenters ?? [])).map(
      (id): Item => ({
        kind: "helpCenter",
        id,
        key: `helpCenter:${id}`,
        root: plainHelpCenterRoot(id),
      }),
    ),
    ...unique(scopes.flatMap((scope) => scope.labels ?? [])).map(
      (id): Item => ({
        kind: "label",
        id,
        key: `label:${id}`,
        root: plainLabelRoot(id),
      }),
    ),
  ]
}

async function loadConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<PlainConnection> {
  const connection = await getPlainConnection(orgId, connectionId, env)
  if (!connection) throw new Error("The Plain connection does not exist")
  return connection
}

/** The files of one Help Center or label, or `not_found`. */
async function readItem(
  apiKey: string,
  item: Item,
): Promise<GitFileChange[] | "not_found"> {
  if (item.kind === "helpCenter") {
    const articles = await listPlainHelpCenterArticles({
      apiKey,
      helpCenterId: item.id,
    })
    return typeof articles === "string"
      ? articles
      : articles.map((article) =>
          plainArticleFile({ helpCenterId: item.id, article }),
        )
  }
  const threads = await listPlainLabelThreads({ apiKey, labelTypeId: item.id })
  return typeof threads === "string"
    ? threads
    : threads.map((thread) => plainThreadFile({ labelTypeId: item.id, thread }))
}

/**
 * The Plain adapter of the Workspace sources sync (ADR-059). Each sync reads
 * each selected Help Center (its published articles) and each selected
 * label (its newest threads), and writes them under `plain/`. An item that
 * left a Help Center or a label goes away in the same commit.
 */
export const plainSourceAdapter: SourceAdapter<PlainSourceScope> = {
  provider: "plain",
  managedPaths: (scope) => items([scope]).map((item) => item.root),
  async fetch({
    orgId,
    connectionId,
    scopes,
    env,
    event,
    existing,
    heldBytes,
    countFailures,
  }) {
    const all = items(scopes)
    const roots = all.map((item) => item.root)
    const threadsOnly = plainThreadEventSchema.safeParse(event).success
    const connection = await loadConnection(orgId, connectionId, env)
    // A revoked connection keeps every file until a reconnect.
    if (connection.status === "revoked") return { files: [], keepPaths: roots }

    return syncSourceItems({
      provider: "plain",
      orgId,
      connectionId,
      items: all,
      // A thread event keeps the article files as they are.
      skip: (item) => threadsOnly && item.kind === "helpCenter",
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      heldBytes,
      read: async (item) => {
        const files = await readItem(connection.apiKey, item)
        return files === "not_found"
          ? {
              missing: `${label(item)} does not exist. Remove it from the source.`,
            }
          : { files }
      },
      isRevoked: (error) => error instanceof PlainUnauthorizedError,
      markRevoked: () =>
        markPlainConnectionRevoked({
          orgId,
          connectionId,
          apiKeyEnc: connection.apiKeyEnc,
        }),
    })
  },
  /** Two list reads (Help Centers, labels) answer for every item of a scope. */
  async checkAccess({ orgId, connectionId, scope, env }) {
    const connection = await loadConnection(orgId, connectionId, env)
    if (connection.status === "revoked") return RECONNECT_DETAIL
    try {
      const problems: string[] = []
      if (scope.helpCenters?.length) {
        const known = new Set(
          (await listPlainHelpCenters(connection.apiKey)).map(
            (center) => center.id,
          ),
        )
        for (const id of scope.helpCenters)
          if (!known.has(id))
            problems.push(
              `ctxpipe cannot read Plain Help Center ${id}. Check that it exists.`,
            )
      }
      if (scope.labels?.length) {
        const known = new Set(
          (await listPlainLabelTypes(connection.apiKey)).map(
            (labelType) => labelType.id,
          ),
        )
        for (const id of scope.labels)
          if (!known.has(id))
            problems.push(
              `ctxpipe cannot read Plain label ${id}. Check that it exists and is not archived.`,
            )
      }
      return problems.length ? problems.join("; ") : null
    } catch (error) {
      if (error instanceof PlainUnauthorizedError) {
        await markPlainConnectionRevoked({
          orgId,
          connectionId,
          apiKeyEnc: connection.apiKeyEnc,
        })
        return RECONNECT_DETAIL
      }
      throw error
    }
  },
  /** A thread event touches only the sources that select a label. */
  matchesEvent: ({ event, scope }) =>
    !plainThreadEventSchema.safeParse(event).success ||
    Boolean(scope.labels?.length),
  syncStatus: ({ orgId, connectionId, scope }) =>
    sourceItemsStatus({
      provider: "plain",
      orgId,
      connectionId,
      roots: plainSourceAdapter.managedPaths(scope),
      reconnectDetail: RECONNECT_DETAIL,
    }),
}
