import { createHash } from "node:crypto"

import type { Env } from "../../config/env.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { SentrySourceScope } from "../../domain/workspace-sources/providers/sentry.js"
import {
  SOURCE_ITEM_MAX_TRIES,
  syncSourceItems,
} from "../../domain/workspace-sources/sync-items.js"
import {
  getSentryConnection,
  getSentryConnectionConfig,
  markSentryConnectionRevoked,
  type SentryConnection,
} from "../../models/sentry-connector.js"
import {
  getSentryProject,
  listSentryIssues,
  SentryUnauthorizedError,
} from "./client.js"
import { sentryProjectFiles, sentryProjectRoot } from "./converter.js"

/** The text that a source of a revoked Sentry connection shows. */
const RECONNECT_DETAIL =
  "Sentry does not accept the token of this connection any more. Reconnect Sentry on the Connectors page."

/** The logs hold this key, so it is a hash and does not name the project. */
const failureKey = (projectSlug: string) =>
  `project:${createHash("sha256").update(projectSlug).digest("hex").slice(0, 16)}`

function missingDetail(projectSlug: string, reason: "not_found" | "forbidden") {
  return reason === "not_found"
    ? `Sentry project ${projectSlug} does not exist, or it has a new slug. Remove it from the source, or select it again.`
    : `ctxpipe cannot read Sentry project ${projectSlug}. Give the internal integration access to it, or remove it from the source.`
}

async function loadConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<SentryConnection> {
  const connection = await getSentryConnection(orgId, connectionId, env)
  if (!connection) throw new Error("The Sentry connection does not exist")
  return connection
}

function markRevoked(connection: SentryConnection) {
  return markSentryConnectionRevoked({
    orgId: connection.orgId,
    connectionId: connection.id,
    apiTokenEnc: connection.apiTokenEnc,
  })
}

/**
 * The Sentry adapter of the Workspace sources sync (ADR-084). Each sync reads
 * each project and its error issues (one request for the project, and one for
 * each page of 100 issues), and writes them under `sentry/projects/<slug>/`.
 * An issue that is outside the limits goes away in the same commit.
 */
export const sentrySourceAdapter: SourceAdapter<SentrySourceScope> = {
  provider: "sentry",
  managedPaths: (scope) => scope.projects.map(sentryProjectRoot),
  async fetch({ orgId, connectionId, scopes, env, existing, countFailures }) {
    const slugs = [...new Set(scopes.flatMap((scope) => scope.projects))]
    const connection = await loadConnection(orgId, connectionId, env)
    // A revoked connection keeps every file until a reconnect.
    if (connection.status === "revoked")
      return { files: [], keepPaths: slugs.map(sentryProjectRoot) }

    return syncSourceItems({
      provider: "sentry",
      orgId,
      connectionId,
      items: slugs.map((slug) => ({
        slug,
        key: failureKey(slug),
        root: sentryProjectRoot(slug),
      })),
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      read: async ({ slug }) => {
        const project = await getSentryProject({
          ...connection,
          projectSlug: slug,
        })
        if (project === "not_found" || project === "forbidden")
          return { missing: missingDetail(slug, project) }
        return {
          files: sentryProjectFiles({
            organizationSlug: connection.organizationSlug,
            project,
            issues: await listSentryIssues({
              ...connection,
              projectId: project.id,
            }),
          }),
        }
      },
      isRevoked: (error) => error instanceof SentryUnauthorizedError,
      markRevoked: () => markRevoked(connection),
    })
  },
  async checkAccess({ orgId, connectionId, scope, env }) {
    const connection = await loadConnection(orgId, connectionId, env)
    // The access check writes its answer to the source row, and only a
    // projection changes it back. `syncStatus` shows a revoked connection at
    // each read, so the source is `ok` again right after a reconnect.
    if (connection.status === "revoked") return null
    const problems: string[] = []
    for (const projectSlug of scope.projects) {
      try {
        const project = await getSentryProject({ ...connection, projectSlug })
        if (project === "not_found" || project === "forbidden")
          problems.push(missingDetail(projectSlug, project))
      } catch (error) {
        if (error instanceof SentryUnauthorizedError) {
          await markRevoked(connection)
          return null
        }
        // During an outage, a failure that the sync recorded still shows.
        const recorded =
          connection.sourceSync?.failures[failureKey(projectSlug)]
        if (recorded && recorded.tries >= SOURCE_ITEM_MAX_TRIES)
          problems.push(recorded.detail)
      }
    }
    return problems.length ? problems.join("; ") : null
  },
  async syncStatus({ orgId, connectionId }) {
    return (await getSentryConnectionConfig(orgId, connectionId))?.status ===
      "revoked"
      ? { status: "out_of_access" as const, detail: RECONNECT_DETAIL }
      : null
  },
}
