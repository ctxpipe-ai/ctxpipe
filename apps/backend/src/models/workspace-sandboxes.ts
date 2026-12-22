import {
  and,
  count,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm"

import {
  getOrgDb,
  getSystemDb,
  tryGetOrgDbOrgId,
  withOrgDbContext,
} from "../db/client.js"
import { organizations } from "../db/schema/auth.js"
import { workspaceSandboxInstances } from "../db/schema/workspaces.js"
import type { WorkspaceRevision } from "../domain/workspaces/revision.js"
import { openWorkflowNamespaceId } from "../openworkflow/namespace.js"
import { markPoolSessionRecorded } from "./agent-sandbox-pool.js"
import { orgSql } from "./workspace-sql.js"

/**
 * `base`: a Workspace base (ADR-048, "Fast start"): a provider snapshot of a
 * sandbox that cloned the Workspace repository and ran setup. New
 * conversations start from it; it runs nothing itself.
 *
 * `ingest`: one shard of an ingestion run (ADR-052). Its `conversationId`
 * holds the ingest thread (`ingest:<runId>:<shard>`), and `latestRunId` holds
 * the OpenWorkflow run id.
 *
 * `pool`: an AgentCore session that holds the clone of its Workspace
 * repository and waits for a new conversation (CTX-1323). It has no
 * conversation and no credentials. `building` while it fills, `live` when it
 * is ready. A claim deletes the row, and the session becomes the
 * conversation's sandbox.
 */
export type SandboxInstanceKind = "chat" | "job" | "base" | "ingest" | "pool"

export type SandboxInstanceRecord = {
  id: string
  kind: SandboxInstanceKind
  orgId: string
  workspaceId: string
  conversationId?: string | null
  desiredUrl?: string | null
  desiredGeneration?: number | null
  desiredSha?: string | null
  provider?: string | null
  providerSandboxId?: string | null
  image?: string | null
  revision?: WorkspaceRevision | null
  latestSnapshotId?: string | null
  latestRunId?: string | null
  /** `stopped`: the provider sandbox is stopped with its files kept; the next turn resumes it. */
  state: SandboxInstanceState
  lastHeartbeatAt: Date
  /**
   * Set when read. A Workspace base's publish time: the insert sets it, and
   * the publish (`updateBuildingBase`) sets it again.
   */
  createdAt?: Date
  /** Set when read: a `building` base whose lease holds (decided in SQL). */
  leaseHeld?: boolean
}

/** `building`: a Workspace base whose build has not finished. */
export type SandboxInstanceState =
  | "live"
  | "stopped"
  | "destroy_failed"
  | "building"

type SandboxInstanceOwnership = Pick<
  SandboxInstanceRecord,
  "kind" | "workspaceId" | "conversationId" | "provider" | "image" | "revision"
>

type SandboxInstanceDeleteOwnership = SandboxInstanceOwnership &
  Pick<SandboxInstanceRecord, "providerSandboxId">

/** The identity a write must still match, so it never takes over another owner's row. */
export function ownershipOf(
  row: SandboxInstanceRecord,
): SandboxInstanceDeleteOwnership {
  return {
    kind: row.kind,
    workspaceId: row.workspaceId,
    conversationId: row.conversationId,
    provider: row.provider,
    image: row.image,
    revision: row.revision,
    providerSandboxId: row.providerSandboxId,
  }
}

export class SandboxInstanceOwnershipConflict extends Error {
  constructor(readonly sandboxKey: string) {
    super(
      `Sandbox instance ${sandboxKey} is already owned by another workspace identity`,
    )
    this.name = "SandboxInstanceOwnershipConflict"
  }
}

/**
 * A Workspace base's `building` row is its build's lease, measured from
 * `last_heartbeat_at` (set when the build was reserved, and renewed by the
 * build while it runs). A build with no heartbeat for this long is lost: its
 * writes stop matching and cleanup removes it.
 */
export const BASE_BUILD_LEASE_MS = 60 * 60_000

/**
 * SQL: this row is a base build whose lease has not lapsed. The one
 * definition: reads return it as `leaseHeld`.
 */
const baseLeaseHeld = and(
  eq(workspaceSandboxInstances.kind, "base"),
  eq(workspaceSandboxInstances.state, "building"),
  sql`${workspaceSandboxInstances.lastHeartbeatAt} > clock_timestamp() - make_interval(secs => ${BASE_BUILD_LEASE_MS / 1000})`,
)

/** A row as read, with whether its base build lease holds. */
const sandboxInstanceColumns = {
  ...getTableColumns(workspaceSandboxInstances),
  leaseHeld: sql<boolean>`coalesce(${baseLeaseHeld}, false)`,
}

function toSandboxInstanceRecord(
  row: typeof workspaceSandboxInstances.$inferSelect & { leaseHeld: boolean },
): SandboxInstanceRecord | null {
  if (
    row.kind !== "chat" &&
    row.kind !== "job" &&
    row.kind !== "base" &&
    row.kind !== "ingest" &&
    row.kind !== "pool"
  )
    return null
  if (
    row.state !== "live" &&
    row.state !== "stopped" &&
    row.state !== "destroy_failed" &&
    row.state !== "building"
  )
    return null
  return {
    id: row.id,
    kind: row.kind,
    orgId: row.orgId,
    workspaceId: row.workspaceId,
    conversationId: row.conversationId,
    desiredUrl: row.desiredUrl,
    desiredGeneration: row.desiredGeneration,
    desiredSha: row.desiredSha,
    provider: row.provider,
    providerSandboxId: row.providerSandboxId,
    image: row.image,
    revision: row.revision,
    latestSnapshotId: row.latestSnapshotId,
    latestRunId: row.latestRunId,
    state: row.state,
    lastHeartbeatAt: row.lastHeartbeatAt,
    createdAt: row.createdAt,
    leaseHeld: row.leaseHeld,
  }
}

function requireSandboxOrgId(orgId: string | null | undefined): string {
  if (!orgId) throw new Error("sandbox orgId is required")
  return orgId
}

async function withSandboxInstanceDb<T>(
  orgId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withOrgDbContext(orgId, fn)
}

export async function persistSandboxInstance(
  input: SandboxInstanceRecord,
  expected?: SandboxInstanceOwnership,
): Promise<void> {
  const orgId = requireSandboxOrgId(input.orgId)
  const now = new Date()
  await withSandboxInstanceDb(orgId, async () => {
    const db = getOrgDb()
    const persisted = await db
      .insert(workspaceSandboxInstances)
      .values({
        id: input.id,
        kind: input.kind,
        orgId,
        workspaceId: input.workspaceId,
        conversationId: input.conversationId ?? null,
        desiredUrl: input.desiredUrl ?? null,
        desiredGeneration: input.desiredGeneration ?? null,
        desiredSha: input.desiredSha ?? null,
        provider: input.provider ?? null,
        providerSandboxId: input.providerSandboxId ?? null,
        image: input.image ?? null,
        revision: input.revision ?? null,
        latestSnapshotId: input.latestSnapshotId ?? null,
        latestRunId: input.latestRunId ?? null,
        state: input.state,
        lastHeartbeatAt: input.lastHeartbeatAt,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: workspaceSandboxInstances.id,
        setWhere: expected
          ? and(
              eq(workspaceSandboxInstances.orgId, orgId),
              eq(workspaceSandboxInstances.workspaceId, expected.workspaceId),
              eq(workspaceSandboxInstances.kind, expected.kind),
              expected.conversationId == null
                ? isNull(workspaceSandboxInstances.conversationId)
                : eq(
                    workspaceSandboxInstances.conversationId,
                    expected.conversationId,
                  ),
              expected.provider == null
                ? isNull(workspaceSandboxInstances.provider)
                : eq(workspaceSandboxInstances.provider, expected.provider),
              expected.image == null
                ? isNull(workspaceSandboxInstances.image)
                : eq(workspaceSandboxInstances.image, expected.image),
              expected.revision == null
                ? isNull(workspaceSandboxInstances.revision)
                : eq(workspaceSandboxInstances.revision, expected.revision),
            )
          : undefined,
        set: {
          kind: input.kind,
          conversationId: input.conversationId ?? null,
          desiredUrl: input.desiredUrl ?? null,
          desiredGeneration: input.desiredGeneration ?? null,
          desiredSha: input.desiredSha ?? null,
          provider: input.provider ?? null,
          providerSandboxId: input.providerSandboxId ?? null,
          image: input.image ?? null,
          revision: input.revision ?? null,
          latestSnapshotId: input.latestSnapshotId ?? null,
          latestRunId: input.latestRunId ?? null,
          state: input.state,
          lastHeartbeatAt: input.lastHeartbeatAt,
          updatedAt: now,
        },
      })
      .returning({ id: workspaceSandboxInstances.id })
    if (expected && persisted.length !== 1)
      throw new SandboxInstanceOwnershipConflict(input.id)
    if (input.provider === "nitro" && input.providerSandboxId)
      await markPoolSessionRecorded(db, input.providerSandboxId)
  })
}

export async function heartbeatSandboxInstance(
  id: string,
  at: Date,
  orgId?: string | null,
): Promise<void> {
  const scopedOrgId = requireSandboxOrgId(orgId)
  await withSandboxInstanceDb(scopedOrgId, async () => {
    await getOrgDb()
      .update(workspaceSandboxInstances)
      .set({ lastHeartbeatAt: at, updatedAt: new Date() })
      .where(
        and(
          eq(workspaceSandboxInstances.id, id),
          eq(workspaceSandboxInstances.orgId, scopedOrgId),
        ),
      )
  })
}

export async function listSandboxInstances(input: {
  workspaceId?: string
  conversationId?: string
  kind?: SandboxInstanceKind
  state?: SandboxInstanceState
}): Promise<SandboxInstanceRecord[]> {
  return orgSql(async () => {
    const db = getOrgDb()
    // Row-level security also scopes this, but a role that skips it (the
    // owner role in local development) would list every org's sandboxes.
    const orgId = requireSandboxOrgId(tryGetOrgDbOrgId())
    const filters = [
      eq(workspaceSandboxInstances.orgId, orgId),
      input.workspaceId
        ? eq(workspaceSandboxInstances.workspaceId, input.workspaceId)
        : undefined,
      input.conversationId
        ? eq(workspaceSandboxInstances.conversationId, input.conversationId)
        : undefined,
      input.kind ? eq(workspaceSandboxInstances.kind, input.kind) : undefined,
      input.state
        ? eq(workspaceSandboxInstances.state, input.state)
        : undefined,
    ].filter((value): value is NonNullable<typeof value> => value != null)
    const rows = await db
      .select(sandboxInstanceColumns)
      .from(workspaceSandboxInstances)
      .where(filters.length > 0 ? and(...filters) : undefined)
    return rows.flatMap((row) => {
      const record = toSandboxInstanceRecord(row)
      return record ? [record] : []
    })
  })
}

/**
 * Providers whose sandboxes keep running (and cost) until they are stopped.
 * Unsandboxed runs have no sandbox.
 */
const RUNNING_SANDBOX_PROVIDERS = ["docker", "agentcore", "nitro"] as const

export type RunningSandboxProvider = (typeof RUNNING_SANDBOX_PROVIDERS)[number]

/**
 * The providers that keep a sandbox's files when it stops, and so can hold a
 * Workspace base. An AgentCore session and a nitro task lose their files
 * when they stop: an idle one is pushed and deleted, and the next turn starts
 * again from git.
 */
export type FileKeepingSandboxProvider = Exclude<
  RunningSandboxProvider,
  "agentcore" | "nitro"
>

export function keepsFilesWhenStopped(
  provider: RunningSandboxProvider,
): provider is FileKeepingSandboxProvider {
  return provider === "docker"
}

export function isRunningSandboxProvider(
  provider: string | null | undefined,
): provider is RunningSandboxProvider {
  return (
    RUNNING_SANDBOX_PROVIDERS as readonly (string | null | undefined)[]
  ).includes(provider)
}

/**
 * The number of sandbox rows of the removed Vercel provider, in the orgs
 * (default: every org). Row-level security shows the rows of an org only in
 * its own context, so the count reads each org in turn.
 */
export async function countVercelSandboxRows(
  orgIds?: readonly string[],
): Promise<number> {
  const ids =
    orgIds ??
    (
      await getSystemDb().select({ id: organizations.id }).from(organizations)
    ).map((org) => org.id)
  let total = 0
  for (const orgId of ids) {
    const [row] = await withOrgDbContext(orgId, (db) =>
      db
        .select({ rows: count() })
        .from(workspaceSandboxInstances)
        .where(
          and(
            eq(workspaceSandboxInstances.orgId, orgId),
            eq(workspaceSandboxInstances.provider, "vercel"),
          ),
        ),
    )
    total += row?.rows ?? 0
  }
  return total
}

/**
 * Sandboxes the org is running now: live conversation and job rows of a
 * running provider, including slots reserved for a create in progress, and
 * Workspace base builds whose lease holds (their builder runs). A finished
 * base is an image or a snapshot and runs nothing, and a lapsed build is
 * being cleaned up, so neither counts. Pool sessions have their own limit
 * (`ORG_POOL_LIMIT`), and a claim moves one into a conversation's slot, so
 * they do not count. `excludingId` leaves out the sandbox
 * about to start, so starting it again never counts twice. `kind` counts
 * only the running sandboxes of that kind.
 */
export async function countRunningSandboxes(
  orgId: string,
  excludingId: string,
  kind?: SandboxInstanceKind,
): Promise<number> {
  return withSandboxInstanceDb(orgId, async () => {
    const [row] = await getOrgDb()
      .select({ running: count() })
      .from(workspaceSandboxInstances)
      .where(
        and(
          eq(workspaceSandboxInstances.orgId, orgId),
          or(
            and(
              eq(workspaceSandboxInstances.state, "live"),
              notInArray(workspaceSandboxInstances.kind, ["base", "pool"]),
            ),
            baseLeaseHeld,
          ),
          inArray(workspaceSandboxInstances.provider, [
            ...RUNNING_SANDBOX_PROVIDERS,
          ]),
          ne(workspaceSandboxInstances.id, excludingId),
          kind ? eq(workspaceSandboxInstances.kind, kind) : undefined,
        ),
      )
    return row?.running ?? 0
  })
}

/**
 * The runs of `workflowName` in this org (top-level input `orgId`), out of
 * `runIds`, that have not finished (pending, running, or sleeping). Every
 * version of the workflow counts. An ingest sandbox of any other run id is an
 * orphan.
 */
export async function unfinishedOrgWorkflowRunIds(
  orgId: string,
  workflowName: string,
  runIds: readonly string[],
): Promise<Set<string>> {
  if (!runIds.length) return new Set()
  const namespaceId = openWorkflowNamespaceId()
  const result = await withSandboxInstanceDb(orgId, () =>
    getOrgDb().execute<{ id: string }>(sql`
      select id from openworkflow.workflow_runs
      where namespace_id = ${namespaceId}
        and workflow_name = ${workflowName}
        and id in (${sql.join(
          runIds.map((id) => sql`${id}`),
          sql`, `,
        )})
        and input->>'orgId' = ${orgId}
        and status in ('pending', 'running', 'sleeping')
    `),
  )
  return new Set(result.rows.map((row) => row.id))
}

export async function getSandboxInstance(
  id: string,
  orgId?: string | null,
): Promise<SandboxInstanceRecord | null> {
  const scopedOrgId = requireSandboxOrgId(orgId)
  return withSandboxInstanceDb(scopedOrgId, async () => {
    const [row] = await getOrgDb()
      .select(sandboxInstanceColumns)
      .from(workspaceSandboxInstances)
      .where(
        and(
          eq(workspaceSandboxInstances.id, id),
          eq(workspaceSandboxInstances.orgId, scopedOrgId),
        ),
      )
      .limit(1)
    return row ? toSandboxInstanceRecord(row) : null
  })
}

export async function deleteSandboxInstance(
  id: string,
  orgId?: string | null,
  expected?: SandboxInstanceDeleteOwnership,
): Promise<void> {
  const scopedOrgId = requireSandboxOrgId(orgId)
  await withSandboxInstanceDb(scopedOrgId, async () => {
    const db = getOrgDb()
    const deleted = await db
      .delete(workspaceSandboxInstances)
      .where(
        and(
          eq(workspaceSandboxInstances.id, id),
          eq(workspaceSandboxInstances.orgId, scopedOrgId),
          expected
            ? eq(workspaceSandboxInstances.workspaceId, expected.workspaceId)
            : undefined,
          expected
            ? eq(workspaceSandboxInstances.kind, expected.kind)
            : undefined,
          expected
            ? expected.conversationId == null
              ? isNull(workspaceSandboxInstances.conversationId)
              : eq(
                  workspaceSandboxInstances.conversationId,
                  expected.conversationId,
                )
            : undefined,
          expected
            ? expected.provider == null
              ? isNull(workspaceSandboxInstances.provider)
              : eq(workspaceSandboxInstances.provider, expected.provider)
            : undefined,
          expected
            ? expected.providerSandboxId == null
              ? isNull(workspaceSandboxInstances.providerSandboxId)
              : eq(
                  workspaceSandboxInstances.providerSandboxId,
                  expected.providerSandboxId,
                )
            : undefined,
          expected
            ? expected.image == null
              ? isNull(workspaceSandboxInstances.image)
              : eq(workspaceSandboxInstances.image, expected.image)
            : undefined,
          expected
            ? expected.revision == null
              ? isNull(workspaceSandboxInstances.revision)
              : eq(workspaceSandboxInstances.revision, expected.revision)
            : undefined,
        ),
      )
      .returning({ id: workspaceSandboxInstances.id })
    if (!expected || deleted.length === 1) return
    const [collision] = await db
      .select({ id: workspaceSandboxInstances.id })
      .from(workspaceSandboxInstances)
      .where(
        and(
          eq(workspaceSandboxInstances.id, id),
          eq(workspaceSandboxInstances.orgId, scopedOrgId),
        ),
      )
      .limit(1)
    if (collision) throw new SandboxInstanceOwnershipConflict(id)
  })
}

/** Record that a conversation sandbox moved to a new commit, if it was still on `from`. */
export async function advanceSandboxInstanceRevision(input: {
  id: string
  orgId: string
  from: WorkspaceRevision
  to: WorkspaceRevision
}): Promise<void> {
  await withSandboxInstanceDb(input.orgId, async () => {
    const moved = await getOrgDb()
      .update(workspaceSandboxInstances)
      .set({ revision: input.to, updatedAt: new Date() })
      .where(
        and(
          eq(workspaceSandboxInstances.id, input.id),
          eq(workspaceSandboxInstances.orgId, input.orgId),
          eq(workspaceSandboxInstances.revision, input.from),
        ),
      )
      .returning({ id: workspaceSandboxInstances.id })
    if (moved.length !== 1) throw new SandboxInstanceOwnershipConflict(input.id)
  })
}

/**
 * Write a Workspace base build's progress (its builder, or its capture with
 * `state: "live"` to publish it) only while its lease holds and its builder
 * is still `builderId`. One conditional UPDATE: it never recreates a row
 * that cleanup deleted, and 0 rows means the build lost its lease. Each
 * write renews the lease (an empty `set` is the build's heartbeat).
 * Publishing sets `created_at` to the publish time: the base's age, and when
 * it superseded the one before.
 */
export async function updateBuildingBase(input: {
  id: string
  orgId: string
  builderId: string | null
  set: Partial<
    Pick<
      SandboxInstanceRecord,
      "providerSandboxId" | "latestSnapshotId" | "revision" | "state"
    >
  >
}): Promise<boolean> {
  return withSandboxInstanceDb(input.orgId, async () => {
    const updated = await getOrgDb()
      .update(workspaceSandboxInstances)
      .set({
        ...input.set,
        // Each write renews the lease; publishing also dates the base.
        lastHeartbeatAt: new Date(),
        ...(input.set.state === "live" ? { createdAt: new Date() } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(workspaceSandboxInstances.id, input.id),
          eq(workspaceSandboxInstances.orgId, input.orgId),
          baseLeaseHeld,
          input.builderId === null
            ? isNull(workspaceSandboxInstances.providerSandboxId)
            : eq(workspaceSandboxInstances.providerSandboxId, input.builderId),
        ),
      )
      .returning({ id: workspaceSandboxInstances.id })
    return updated.length === 1
  })
}

/**
 * Take one ready pool session of the Workspace for a new conversation, and
 * give its provider session id, or null when none is ready. The row goes in
 * the same statement, and `skip locked` passes over a row that a parallel
 * claim holds, so two claims never get the same session. Only a session of
 * the same repository, generation, connection and default branch, made
 * after `readySince`, matches.
 */
export async function claimPoolSession(input: {
  orgId: string
  workspaceId: string
  revision: Pick<WorkspaceRevision, "remote" | "generation" | "defaultBranch">
  readySince: Date
}): Promise<string | null> {
  const t = workspaceSandboxInstances
  return withSandboxInstanceDb(input.orgId, async () => {
    const ready = getOrgDb()
      .select({ id: t.id })
      .from(t)
      .where(
        and(
          eq(t.orgId, input.orgId),
          eq(t.workspaceId, input.workspaceId),
          eq(t.kind, "pool"),
          eq(t.state, "live"),
          isNotNull(t.providerSandboxId),
          gt(t.lastHeartbeatAt, input.readySince),
          // The same binding as `sameWorkspaceBinding` (revision.ts), which
          // the fill checks before it reserves a row.
          sql`${t.revision}->'remote'->>'url' = ${input.revision.remote.url}`,
          sql`coalesce(${t.revision}->'remote'->>'connectionId', '') = ${input.revision.remote.connectionId ?? ""}`,
          sql`(${t.revision}->>'generation')::int = ${input.revision.generation}`,
          sql`${t.revision}->>'defaultBranch' = ${input.revision.defaultBranch}`,
        ),
      )
      .limit(1)
      .for("update", { skipLocked: true })
    const [claimed] = await getOrgDb()
      .delete(t)
      // A scalar subquery runs once: `in (...)` may run it again for each
      // row and lock a row that the delete then misses.
      .where(eq(t.id, sql`(${ready})`))
      .returning({ providerSandboxId: t.providerSandboxId })
    return claimed?.providerSandboxId ?? null
  })
}
