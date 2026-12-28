import { isDeepStrictEqual } from "node:util"

import { and, asc, eq, inArray, ne, sql } from "drizzle-orm"

import { type Db, getSystemDb, withOrgDbContext } from "../db/client.js"
import { organizations } from "../db/schema/auth.js"
import { repositories } from "../db/schema/repositories.js"
import { workspaceSources } from "../db/schema/workspace_sources.js"
import { workspaces } from "../db/schema/workspaces.js"
import {
  type PlannedSourceRow,
  unmatchedSourceDetail,
} from "../domain/workspace-sources/projection-plan.js"
import { sourceRepositoryUrls } from "../domain/workspace-sources/providers/git.js"
import type { RepositoryRename } from "../domain/workspace-sources/repository-renames.js"
import { sourceProviderSchema } from "../domain/workspace-sources/sources-file.js"
import { normalizeWorkspaceRepositoryUrl } from "../domain/workspaces/slug.js"
import { generateObjectId } from "../lib/id.js"
import { log } from "../observability/logger.js"
import { openWorkflowNamespaceId } from "../openworkflow/namespace.js"
import { getOrganizationPlan } from "./organization-plan.js"
import {
  holdsTarget,
  isRepositoryRename,
  lastGoodTarget,
  listLinkedRepositoryPins,
  planSourceStates,
  sameSourceState,
} from "./workspace-source-state.js"

export type WorkspaceSourceRow = typeof workspaceSources.$inferSelect

/**
 * The same source entry: provider, connection and scope, not the status.
 * jsonb does not keep the key order of the stored scope, so compare by value.
 */
export function sameSource(
  row: Pick<WorkspaceSourceRow, "provider" | "connectionId" | "scope">,
  planned: Pick<PlannedSourceRow, "provider" | "connectionId" | "scope">,
): boolean {
  return (
    row.provider === planned.provider &&
    row.connectionId === planned.connectionId &&
    isDeepStrictEqual(row.scope, planned.scope)
  )
}

/** The statuses of a source that the source limit of a plan counts. */
const COUNTED_SOURCE_STATUSES = ["ok", "over_limit"] as const

const OVER_LIMIT = {
  status: "over_limit" as const,
  statusDetail:
    "The plan of the organization has no room for this source. ctxpipe does not sync it now, and it keeps what it read before.",
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0]

/** One change of the places under the limit runs at a time for an organization. */
async function lockSourceLimit(tx: Tx, orgId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`source_limit:${orgId}`}, 0))`,
  )
}

/**
 * The ids of the sources that have no place under the limit. The oldest
 * sources keep their place: the order is the creation time and then the id. A
 * new projection changes neither, also when the source file moves.
 */
function sourcesOverLimit(
  rows: ReadonlyArray<{ id: string; createdAt: Date }>,
  limit: number,
): Set<string> {
  return new Set(
    [...rows]
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          (a.id < b.id ? -1 : 1),
      )
      .slice(limit)
      .map((row) => row.id),
  )
}

/** The number of sources of all Workspaces that the limit counts. */
export async function countPlanSources(orgId: string): Promise<number> {
  return withOrgDbContext(orgId, (db) =>
    db.$count(
      workspaceSources,
      and(
        eq(workspaceSources.orgId, orgId),
        inArray(workspaceSources.status, [...COUNTED_SOURCE_STATUSES]),
      ),
    ),
  )
}

/**
 * Stop each source that has no place under the limit any more, and return
 * the stopped sources that have a place now, oldest first. With no limit,
 * each stopped source has one.
 */
export async function enforceSourceLimit(input: {
  orgId: string
  limit: number | null
}): Promise<Array<{ id: string; workspaceId: string }>> {
  const { orgId, limit } = input
  return withOrgDbContext(orgId, (db) =>
    db.transaction(async (tx) => {
      if (limit !== null) await lockSourceLimit(tx, orgId)
      const rows = await tx
        .select({
          id: workspaceSources.id,
          workspaceId: workspaceSources.workspaceId,
          status: workspaceSources.status,
          createdAt: workspaceSources.createdAt,
        })
        .from(workspaceSources)
        .where(
          and(
            eq(workspaceSources.orgId, orgId),
            inArray(
              workspaceSources.status,
              limit === null ? ["over_limit"] : [...COUNTED_SOURCE_STATUSES],
            ),
          ),
        )
        .orderBy(asc(workspaceSources.createdAt), asc(workspaceSources.id))
      const over =
        limit === null ? new Set<string>() : sourcesOverLimit(rows, limit)
      const stop = rows.filter((row) => row.status === "ok" && over.has(row.id))
      if (stop.length)
        await tx
          .update(workspaceSources)
          .set({ ...OVER_LIMIT, updatedAt: new Date() })
          .where(
            inArray(
              workspaceSources.id,
              stop.map((row) => row.id),
            ),
          )
      return rows.filter(
        (row) => row.status === "over_limit" && !over.has(row.id),
      )
    }),
  )
}

/**
 * Whether a repository has only sources that are over the limit of the plan,
 * so that no ingestion of it can start. A Workspace repository, and a
 * repository that no source names, have no such limit.
 */
export async function isRepositoryOverSourceLimit(input: {
  orgId: string
  repositoryId: string
}): Promise<boolean> {
  const plan = await getOrganizationPlan(input.orgId)
  if (!plan || plan.sourceLimit === null) return false
  return withOrgDbContext(input.orgId, async (db) => {
    const [repository] = await db
      .select({ gitUrl: repositories.gitUrl })
      .from(repositories)
      .where(eq(repositories.id, input.repositoryId))
    if (!repository) return false
    const url = normalizeWorkspaceRepositoryUrl(repository.gitUrl)
    const naming = (
      await db
        .select({
          provider: workspaceSources.provider,
          scope: workspaceSources.scope,
          status: workspaceSources.status,
        })
        .from(workspaceSources)
        .where(
          and(
            eq(workspaceSources.orgId, input.orgId),
            inArray(workspaceSources.status, [...COUNTED_SOURCE_STATUSES]),
          ),
        )
    ).filter((row) => sourceRepositoryUrls(row).includes(url))
    if (!naming.length || naming.some((row) => row.status === "ok"))
      return false
    const own = await db
      .select({ url: workspaces.workspaceRepositoryUrl })
      .from(workspaces)
      .where(eq(workspaces.orgId, input.orgId))
    return !own.some((row) => normalizeWorkspaceRepositoryUrl(row.url) === url)
  })
}

function sameRow(row: WorkspaceSourceRow, planned: PlannedSourceRow): boolean {
  return (
    sameSource(row, planned) &&
    row.status === planned.status &&
    row.statusDetail === planned.statusDetail
  )
}

/**
 * Make the rows of one Workspace match the planned projection of `revision`.
 * Running it again with the same plan changes nothing. Returns the rows that
 * it removed and the rows whose content changed, with their old values.
 *
 * When the plan cannot tell if a missing source left the file (see
 * `unmatchedSourceDetail`), the row of a missing source with a last good
 * target stays as `invalid`, so its files stay. An `invalid` row keeps the
 * last good target of its source in its state.
 *
 * With a `sourceLimit`, a planned `ok` row with no place under the limit
 * becomes `over_limit`. The limit counts the rows of all Workspaces.
 */
export async function replaceWorkspaceSourceRows(input: {
  orgId: string
  workspaceId: string
  revision: string
  rows: readonly PlannedSourceRow[]
  /**
   * The old key of a row whose source moved to a new key, by new key: the
   * conversion moves an entry of `.ctxpipe/sources.yaml` to a file.
   */
  movedFrom?: ReadonlyMap<string, string>
  /**
   * The GitHub repository renames of the Workspace (CTX-1752): a renamed
   * repository keeps the pin of its old URL.
   */
  renames?: readonly RepositoryRename[]
  /** The source limit of the plan. Null or absent: no limit. */
  sourceLimit?: number | null
}): Promise<{
  /** The rows as this call stored them. */
  rows: PlannedSourceRow[]
  /** The keys of the `ok` rows that were over the limit before. */
  resumed: string[]
  removed: WorkspaceSourceRow[]
  changed: Array<{ before: WorkspaceSourceRow; after: PlannedSourceRow }>
  added: PlannedSourceRow[]
}> {
  return withOrgDbContext(input.orgId, (db) =>
    db.transaction(async (tx) => {
      const limit = input.sourceLimit ?? null
      if (limit !== null) await lockSourceLimit(tx, input.orgId)
      // Lock the rows: a pin write (`updateLinkedRepositoryPin`) waits, so
      // this write cannot undo its SHAs.
      const existing = await tx
        .select()
        .from(workspaceSources)
        .where(eq(workspaceSources.workspaceId, input.workspaceId))
        .for("update")
      const [workspace] = await tx
        .select({ url: workspaces.workspaceRepositoryUrl })
        .from(workspaces)
        .where(eq(workspaces.id, input.workspaceId))
      const plannedKeys = new Set(input.rows.map((row) => row.sourceKey))
      const unmatchedDetail = unmatchedSourceDetail(input.rows)
      const held = (row: WorkspaceSourceRow) =>
        unmatchedDetail !== null && holdsTarget(row)
      const missing = existing.filter((row) => !plannedKeys.has(row.sourceKey))
      const removed = missing.filter((row) => !held(row))
      let plan: PlannedSourceRow[] = [
        ...input.rows,
        ...missing.filter(held).map((row) => ({
          sourceKey: row.sourceKey,
          provider: sourceProviderSchema.safeParse(row.provider).data ?? null,
          connectionId: row.connectionId,
          scope: row.scope,
          status: "invalid" as const,
          statusDetail: unmatchedDetail,
        })),
      ]
      const byKey = new Map(existing.map((row) => [row.sourceKey, row]))
      const now = new Date()
      // A source that moved to another file is the same source, so it keeps
      // its id and its age: they give its place under the limit.
      const movedIds = new Set<string>()
      const origins = new Map<
        string,
        { id: string; createdAt: Date; before?: WorkspaceSourceRow }
      >()
      for (const planned of plan) {
        const before =
          byKey.get(planned.sourceKey) ??
          removed.find((row) => {
            const target = lastGoodTarget(row)
            return (
              row.sourceKey === input.movedFrom?.get(planned.sourceKey) ||
              (planned.provider !== null && sameSource(row, planned)) ||
              (target !== null &&
                isRepositoryRename(input.renames ?? [], target, planned))
            )
          })
        const id =
          before && !movedIds.has(before.id)
            ? before.id
            : generateObjectId("wsrc")
        movedIds.add(id)
        origins.set(planned.sourceKey, {
          id,
          createdAt: before?.createdAt ?? now,
          before,
        })
      }
      const originOf = (planned: PlannedSourceRow) => {
        const origin = origins.get(planned.sourceKey)
        if (!origin) throw new Error("A planned source has no origin")
        return origin
      }
      if (limit !== null) {
        const others = await tx
          .select({
            id: workspaceSources.id,
            createdAt: workspaceSources.createdAt,
          })
          .from(workspaceSources)
          .where(
            and(
              eq(workspaceSources.orgId, input.orgId),
              ne(workspaceSources.workspaceId, input.workspaceId),
              inArray(workspaceSources.status, [...COUNTED_SOURCE_STATUSES]),
            ),
          )
        const over = sourcesOverLimit(
          [
            ...others,
            ...plan.filter((row) => row.status === "ok").map(originOf),
          ],
          limit,
        )
        plan = plan.map((row) =>
          row.status === "ok" && over.has(originOf(row).id)
            ? { ...row, ...OVER_LIMIT }
            : row,
        )
      }
      const states = planSourceStates({
        existing,
        planned: plan,
        workspaceUrl: workspace?.url ?? null,
        movedFrom: input.movedFrom,
        renames: input.renames,
      })
      if (removed.length)
        await tx.delete(workspaceSources).where(
          inArray(
            workspaceSources.id,
            removed.map((row) => row.id),
          ),
        )
      const changed: Array<{
        before: WorkspaceSourceRow
        after: PlannedSourceRow
      }> = []
      const added: PlannedSourceRow[] = []
      for (const planned of plan) {
        const current = byKey.get(planned.sourceKey)
        const state = states.get(planned.sourceKey) ?? {}
        if (!current) {
          added.push(planned)
          await tx.insert(workspaceSources).values({
            id: originOf(planned).id,
            orgId: input.orgId,
            workspaceId: input.workspaceId,
            ...planned,
            state,
            revision: input.revision,
            createdAt: originOf(planned).createdAt,
            updatedAt: now,
          })
          continue
        }
        const sameState = sameSourceState(current.state, state)
        if (sameRow(current, planned)) {
          if (current.revision !== input.revision || !sameState)
            await tx
              .update(workspaceSources)
              .set({ revision: input.revision, state })
              .where(eq(workspaceSources.id, current.id))
          continue
        }
        changed.push({ before: current, after: planned })
        await tx
          .update(workspaceSources)
          .set({ ...planned, state, revision: input.revision, updatedAt: now })
          .where(eq(workspaceSources.id, current.id))
      }
      const resumed = plan
        .filter(
          (row) =>
            row.status === "ok" &&
            originOf(row).before?.status === "over_limit",
        )
        .map((row) => row.sourceKey)
      return { rows: plan, resumed, removed, changed, added }
    }),
  )
}

export async function listWorkspaceSourceRows(input: {
  orgId: string
  workspaceId: string
}): Promise<WorkspaceSourceRow[]> {
  return withOrgDbContext(input.orgId, (db) =>
    db
      .select()
      .from(workspaceSources)
      .where(eq(workspaceSources.workspaceId, input.workspaceId))
      .orderBy(workspaceSources.sourceKey),
  )
}

/** The source rows that use one connection, with their Workspace. */
export async function listConnectionSourceRows(input: {
  orgId: string
  connectionId: string
  status?: WorkspaceSourceRow["status"]
}) {
  return withOrgDbContext(input.orgId, (db) =>
    db
      .select({
        source: workspaceSources,
        workspaceSlug: workspaces.slug,
        workspaceName: workspaces.displayName,
        workspaceRepositoryUrl: workspaces.workspaceRepositoryUrl,
      })
      .from(workspaceSources)
      .innerJoin(workspaces, eq(workspaces.id, workspaceSources.workspaceId))
      .where(
        and(
          eq(workspaceSources.connectionId, input.connectionId),
          input.status ? eq(workspaceSources.status, input.status) : undefined,
        ),
      )
      .orderBy(workspaces.slug, workspaceSources.sourceKey),
  )
}

/**
 * The connections of each organization that have at least one `ok` source,
 * with the provider of those sources. Rows are org-isolated, so the read
 * goes through each organization in turn.
 */
export async function listConnectionsWithOkSources(): Promise<
  Array<{ orgId: string; connectionId: string; provider: string }>
> {
  const orgs = await getSystemDb()
    .select({ id: organizations.id })
    .from(organizations)
  const found: Array<{
    orgId: string
    connectionId: string
    provider: string
  }> = []
  for (const { id } of orgs) {
    // One org that fails to read does not stop the scan of the others.
    const rows = await withOrgDbContext(id, (db) =>
      db
        .selectDistinct({
          connectionId: workspaceSources.connectionId,
          provider: workspaceSources.provider,
        })
        .from(workspaceSources)
        .where(eq(workspaceSources.status, "ok")),
    ).catch((error: unknown) => {
      log.error({
        step: "workspace_sources.list_ok_connections",
        orgId: id,
        message: error instanceof Error ? error.message : String(error),
      })
      return []
    })
    for (const row of rows)
      if (row.connectionId && row.provider)
        found.push({
          orgId: id,
          connectionId: row.connectionId,
          provider: row.provider,
        })
  }
  return found
}

/** True when a daily sources sync run exists for the UTC `day` (YYYY-MM-DD). */
export async function hasDailySourcesSyncRun(day: string): Promise<boolean> {
  const found = await getSystemDb().execute(sql`
    select 1 from openworkflow.workflow_runs
    where namespace_id = ${openWorkflowNamespaceId()}
      and workflow_name = 'workspace-sources-daily-sync'
      and input->>'day' = ${day}
    limit 1
  `)
  return found.rows.length > 0
}

/**
 * Set the status of one source row when the sync finds its scope out of
 * reach for good. The next projection of the Workspace computes the status
 * again from the file and the provider.
 */
export async function setWorkspaceSourceStatus(input: {
  orgId: string
  id: string
  status: WorkspaceSourceRow["status"]
  statusDetail: string
}): Promise<void> {
  await withOrgDbContext(input.orgId, (db) =>
    db
      .update(workspaceSources)
      .set({
        status: input.status,
        statusDetail: input.statusDetail,
        updatedAt: new Date(),
      })
      .where(eq(workspaceSources.id, input.id)),
  )
}

/**
 * Record a new access check of one source row. The row keeps its revision;
 * a projection of a newer revision since the read wins.
 */
export async function recordSourceAccessCheck(input: {
  orgId: string
  id: string
  revision: string
  status: "ok" | "out_of_access" | "over_limit"
  statusDetail: string | null
}): Promise<void> {
  await withOrgDbContext(input.orgId, (db) =>
    db
      .update(workspaceSources)
      .set({
        status: input.status,
        statusDetail: input.statusDetail,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(workspaceSources.id, input.id),
          eq(workspaceSources.revision, input.revision),
        ),
      ),
  )
}

/**
 * The Workspaces that use one GitHub connection: for its own Workspace
 * repository, for linked repositories whose org repository row it reads, or
 * both.
 */
export async function listGithubConnectionWorkspaces(input: {
  orgId: string
  connectionId: string
}): Promise<
  Array<{
    workspaceId: string
    workspaceSlug: string
    workspaceName: string
    workspaceRepository: boolean
    linkedRepositories: number
  }>
> {
  return withOrgDbContext(input.orgId, async (db) => {
    const [rows, linked, bound] = await Promise.all([
      db
        .select({
          id: workspaces.id,
          slug: workspaces.slug,
          displayName: workspaces.displayName,
          githubConnectionId: workspaces.githubConnectionId,
        })
        .from(workspaces)
        .orderBy(workspaces.slug),
      listLinkedRepositoryPins(db),
      db
        .select({ gitUrl: repositories.gitUrl })
        .from(repositories)
        .where(eq(repositories.githubConnectionId, input.connectionId)),
    ])
    const readable = new Set(
      bound.map((row) => normalizeWorkspaceRepositoryUrl(row.gitUrl)),
    )
    return rows.flatMap((workspace) => {
      const linkedRepositories = linked.filter(
        (row) =>
          row.workspaceId === workspace.id &&
          readable.has(normalizeWorkspaceRepositoryUrl(row.gitUrl)),
      ).length
      const workspaceRepository =
        workspace.githubConnectionId === input.connectionId
      if (!workspaceRepository && !linkedRepositories) return []
      return [
        {
          workspaceId: workspace.id,
          workspaceSlug: workspace.slug,
          workspaceName: workspace.displayName,
          workspaceRepository,
          linkedRepositories,
        },
      ]
    })
  })
}
