import { and, eq, inArray, sql } from "drizzle-orm"

import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { connections } from "../../db/schema/connections.js"
import { repositories } from "../../db/schema/repositories.js"
import { workspaceSources } from "../../db/schema/workspace_sources.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { log } from "../../observability/logger.js"
import { normalizeWorkspaceRepositoryUrl } from "../workspaces/slug.js"
import type { SourceProvider } from "./sources-file.js"
import { workspaceCoverage } from "./workspace-coverage.js"

type LegacyHandoverInput = {
  orgId: string
  connectionId: string
  /** The old sync repository of the legacy binding. */
  repositoryGitUrl: string
}

/**
 * True when a Workspace on this repository has a working source of the same
 * connection (ADR-050). Then only the Workspace sources sync writes the
 * provider content there, and the legacy binding must not write. That sync
 * leaves out a Workspace that GitHub does not confirm, so the legacy binding
 * goes on there.
 */
export async function isLegacyBindingHandedOver(
  provider: SourceProvider,
  input: LegacyHandoverInput,
): Promise<boolean> {
  const target = normalizeWorkspaceRepositoryUrl(input.repositoryGitUrl)
  const rows = await withOrgDbContext(input.orgId, (db) =>
    db
      .selectDistinct({
        url: workspaces.workspaceRepositoryUrl,
        connectionId: workspaces.githubConnectionId,
      })
      .from(workspaceSources)
      .innerJoin(workspaces, eq(workspaces.id, workspaceSources.workspaceId))
      .where(
        and(
          eq(workspaceSources.orgId, input.orgId),
          eq(workspaceSources.provider, provider),
          eq(workspaceSources.connectionId, input.connectionId),
          // The source also owns the content while it is over the limit of
          // the plan: the legacy sync must not go around that limit.
          inArray(workspaceSources.status, ["ok", "over_limit"]),
        ),
      ),
  )
  const env = parseEnv(process.env)
  for (const row of rows)
    if (
      normalizeWorkspaceRepositoryUrl(row.url) === target &&
      (await workspaceCoverage({ orgId: input.orgId, env, ...row })) ===
        "covers"
    )
      return true
  return false
}

/**
 * The legacy sync gate. A failed lookup logs a warning and lets the legacy
 * sync run, so a database problem never stops the mirror. The warning uses
 * the global logger, because some callers have no logger in their context.
 */
export async function legacyBindingHandedOver(
  provider: SourceProvider,
  input: LegacyHandoverInput,
  check: typeof isLegacyBindingHandedOver = isLegacyBindingHandedOver,
): Promise<boolean> {
  try {
    return await check(provider, input)
  } catch (error) {
    log.warn({
      step: "workspace_sources.legacy_handover",
      message: "The legacy handover check failed; the legacy sync runs",
      provider,
      connectionId: input.connectionId,
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

/**
 * The git URL of the old sync repository that `connections.config.repositoryId`
 * names (Linear, Notion, PagerDuty, Slack), or null.
 */
export async function configBoundRepositoryUrl(input: {
  orgId: string
  connectionId: string
}): Promise<string | null> {
  const [row] = await withOrgDbContext(input.orgId, (db) =>
    db
      .select({ gitUrl: repositories.gitUrl })
      .from(connections)
      .innerJoin(
        repositories,
        and(
          eq(repositories.orgId, connections.orgId),
          eq(repositories.id, sql`${connections.config}->>'repositoryId'`),
        ),
      )
      .where(
        and(
          eq(connections.id, input.connectionId),
          eq(connections.orgId, input.orgId),
        ),
      )
      .limit(1),
  )
  return row?.gitUrl ?? null
}

/**
 * Turn off a migrated legacy binding when the first write of a source of its
 * connection is accepted in the Workspace whose repository is the old sync
 * repository, that is after the migration PR merges (ADR-050). Until then
 * the legacy sync can write, so no content is lost in the window. A
 * failure logs a warning; the next write tries again.
 */
export async function handOverLegacyBinding(input: {
  orgId: string
  workspaceId: string
  provider: SourceProvider
  connectionId: string
}): Promise<void> {
  const { orgId, workspaceId, provider, connectionId } = input
  const { SOURCE_MIGRATION_HOOKS } = await import("./migration-plan.js")
  const hook = SOURCE_MIGRATION_HOOKS[provider]
  if (!hook?.disableLegacy || !hook.legacyRepositoryUrl) return
  try {
    const [workspace] = await withOrgDbContext(orgId, (db) =>
      db
        .select({ url: workspaces.workspaceRepositoryUrl })
        .from(workspaces)
        .where(and(eq(workspaces.orgId, orgId), eq(workspaces.id, workspaceId)))
        .limit(1),
    )
    const url = await hook.legacyRepositoryUrl({ orgId, connectionId })
    if (
      workspace &&
      url &&
      normalizeWorkspaceRepositoryUrl(url) ===
        normalizeWorkspaceRepositoryUrl(workspace.url)
    )
      await hook.disableLegacy({ orgId, connectionId })
  } catch (error) {
    log.warn({
      step: "workspace_sources.legacy_handover",
      message: "The legacy handover failed; the next write tries again",
      provider,
      connectionId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
