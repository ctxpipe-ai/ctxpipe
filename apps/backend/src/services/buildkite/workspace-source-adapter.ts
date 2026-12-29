import type { Env } from "../../config/env.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { BuildkiteSourceScope } from "../../domain/workspace-sources/providers/buildkite.js"
import {
  SOURCE_ITEM_MAX_TRIES,
  sourceItemsStatus,
  syncSourceItems,
} from "../../domain/workspace-sources/sync-items.js"
import {
  type BuildkiteConnection,
  getBuildkiteConnection,
  markBuildkiteConnectionRevoked,
} from "../../models/buildkite-connector.js"
import {
  BuildkiteUnauthorizedError,
  getBuildkitePipeline,
  listBuildkiteBuilds,
} from "./client.js"
import { buildkitePipelineFiles, buildkitePipelineRoot } from "./converter.js"

/** The text that a source of a revoked Buildkite connection shows. */
const RECONNECT_DETAIL =
  "Buildkite does not accept the API access token of this connection any more. Reconnect Buildkite on the Connectors page."

const failureKey = (pipelineSlug: string) => `pipeline:${pipelineSlug}`

function missingDetail(
  pipelineSlug: string,
  reason: "not_found" | "forbidden",
) {
  return reason === "not_found"
    ? `Buildkite pipeline ${pipelineSlug} does not exist. Remove it from the source.`
    : `ctxpipe cannot read Buildkite pipeline ${pipelineSlug}. Give the API access token access to it, or remove it from the source.`
}

async function loadConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<BuildkiteConnection> {
  const connection = await getBuildkiteConnection(orgId, connectionId, env)
  if (!connection) throw new Error("The Buildkite connection does not exist")
  return connection
}

function markRevoked(connection: BuildkiteConnection) {
  return markBuildkiteConnectionRevoked({
    orgId: connection.orgId,
    connectionId: connection.id,
    apiTokenEnc: connection.apiTokenEnc,
  })
}

/**
 * The Buildkite adapter of the Workspace sources sync (ADR-057). Each sync
 * reads each pipeline and its latest finished builds (two requests for each
 * pipeline), and writes them under `buildkite/pipelines/<slug>/`. A build
 * that is no longer among the latest goes away in the same commit.
 */
export const buildkiteSourceAdapter: SourceAdapter<BuildkiteSourceScope> = {
  provider: "buildkite",
  managedPaths: (scope) => scope.pipelines.map(buildkitePipelineRoot),
  async fetch({
    orgId,
    connectionId,
    scopes,
    env,
    existing,
    heldBytes,
    countFailures,
  }) {
    const slugs = [...new Set(scopes.flatMap((scope) => scope.pipelines))]
    const roots = slugs.map(buildkitePipelineRoot)
    const connection = await loadConnection(orgId, connectionId, env)
    // A revoked connection keeps every file until a reconnect.
    if (connection.status === "revoked") return { files: [], keepPaths: roots }

    return syncSourceItems({
      provider: "buildkite",
      orgId,
      connectionId,
      items: slugs.map((slug) => ({
        slug,
        key: failureKey(slug),
        root: buildkitePipelineRoot(slug),
      })),
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      heldBytes,
      read: async ({ slug }) => {
        const request = {
          apiToken: connection.apiToken,
          organizationSlug: connection.organizationSlug,
          pipelineSlug: slug,
        }
        const pipeline = await getBuildkitePipeline(request)
        if (pipeline === "not_found" || pipeline === "forbidden")
          return { missing: missingDetail(slug, pipeline) }
        return {
          files: buildkitePipelineFiles({
            organizationSlug: connection.organizationSlug,
            pipeline,
            builds: await listBuildkiteBuilds(request),
          }),
        }
      },
      isRevoked: (error) => error instanceof BuildkiteUnauthorizedError,
      markRevoked: () => markRevoked(connection),
    })
  },
  async checkAccess({ orgId, connectionId, scope, env }) {
    const connection = await loadConnection(orgId, connectionId, env)
    if (connection.status === "revoked") return RECONNECT_DETAIL
    const problems: string[] = []
    for (const pipelineSlug of scope.pipelines) {
      try {
        const pipeline = await getBuildkitePipeline({
          apiToken: connection.apiToken,
          organizationSlug: connection.organizationSlug,
          pipelineSlug,
        })
        if (pipeline === "not_found" || pipeline === "forbidden")
          problems.push(missingDetail(pipelineSlug, pipeline))
      } catch (error) {
        if (error instanceof BuildkiteUnauthorizedError) {
          await markRevoked(connection)
          return RECONNECT_DETAIL
        }
        // During an outage, a failure that the sync recorded still shows.
        const recorded =
          connection.sourceSync?.failures[failureKey(pipelineSlug)]
        if (recorded && recorded.tries >= SOURCE_ITEM_MAX_TRIES)
          problems.push(recorded.detail)
      }
    }
    return problems.length ? problems.join("; ") : null
  },
  syncStatus: ({ orgId, connectionId, scope }) =>
    sourceItemsStatus({
      provider: "buildkite",
      orgId,
      connectionId,
      roots: buildkiteSourceAdapter.managedPaths(scope),
      reconnectDetail: RECONNECT_DETAIL,
    }),
}
