import { sql } from "drizzle-orm"
import {
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  pgView,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  vector,
} from "drizzle-orm/pg-core"

import type { WorkspaceUpgradePayload } from "../../domain/upgrades/registry.js"
import type { UnbornBootstrapBinding } from "../../domain/workspaces/bootstrap-input.js"
import type { ConnectorMirrorSource } from "../../domain/workspaces/connector-mirror.js"
import type { IngestPublishSource } from "../../domain/workspaces/extraction-source.js"
import type { HydratePhaseRecord } from "../../domain/workspaces/hydrate-phases.js"
import type { WorkspaceRevision } from "../../domain/workspaces/revision.js"
import type {
  WorkspaceSemanticHandoff,
  WorkspaceWritePlanning,
  WriteJobUnchangedFiles,
} from "../../domain/workspaces/write-job-intent.js"
import type { GitFileChange } from "../../services/git/file-change.js"
import { connections } from "./connections.js"
import { EMBEDDING_DIMENSIONS } from "./objects.js"
import { orgCondition, orgIsolationPolicy } from "./org-rls.js"

/**
 * Context Workspace (`ws_`). One workspace repository URL per org; slug unique per org.
 */
export const workspaces = pgTable.withRLS(
  "workspaces",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    slug: text("slug").notNull(),
    displayName: text("display_name").notNull(),
    workspaceRepositoryUrl: text("workspace_repository_url").notNull(),
    /** Root folder in the repository (CTX-709); `""` is the repository root. */
    rootPath: text("root_path").notNull().default(""),
    githubConnectionId: text("github_connection_id").references(
      () => connections.id,
      { onDelete: "set null" },
    ),
    desiredGeneration: integer("desired_generation").notNull().default(1),
    desiredSha: text("desired_sha"),
    desiredDefaultBranch: text("desired_default_branch"),
    activeRevision: jsonb("active_revision").$type<WorkspaceRevision>(),
    activeProjectionUrl: text("active_projection_url"),
    activeProjectionSha: text("active_projection_sha"),
    indexedSha: text("indexed_sha"),
    writeStatus: text("write_status").notNull().default("unknown"),
    hydrateStatus: text("hydrate_status").notNull().default("pending"),
    hydrateError: text("hydrate_error"),
    lastJobAt: timestamp("last_job_at", {
      withTimezone: true,
      mode: "date",
    }),
    hydratePhases: jsonb("hydrate_phases").$type<HydratePhaseRecord | null>(),
    readOnlyReason: text("read_only_reason"),
    /**
     * A cache of `.ctxpipe/workspace.yaml` at the active projection SHA
     * (`workspace-format.ts`). Git is the source of truth: hydrate writes the
     * value again for each projection. Null before the first hydrate that
     * reads the file; `-1` when the file is not valid.
     */
    formatVersion: integer("format_version"),
    /**
     * The count of main-era knowledge files that only the legacy overlay
     * serves (ADR-053): the Workspace repository does not hold them. Hydrate
     * writes the value again for each projection. The knowledge plane does
     * not serve these files, so the UI and MCP tell the operator to merge
     * the format upgrade and to start the re-ingestion (CTX-1715). Null
     * before the first hydrate or backfill that counts them.
     */
    legacyKnowledgeFiles: integer("legacy_knowledge_files"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("workspaces_org_id_slug_uidx").on(
      t.orgId,
      sql`lower(${t.slug})`,
    ),
    unique("workspaces_org_id_repository_url_uidx").on(
      t.orgId,
      t.workspaceRepositoryUrl,
    ),
    index("workspaces_org_id_idx").on(t.orgId),
    orgIsolationPolicy(t.orgId),
  ],
)

export const workspaceKnowledgeUnits = pgTable.withRLS(
  "workspace_knowledge_units",
  {
    servingId: text("serving_id").primaryKey(),
    orgId: text("org_id").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    kind: text("kind"),
    /** Front-matter `title`, else the first Markdown heading. */
    title: text("title"),
    /** Connector root of a mirror path, else `authored`. Null before the first hydrate that sets it. */
    source: text("source"),
    body: text("body").notNull(),
    /**
     * The SHA of the hydrate that last wrote this row. The row has the same
     * content at that SHA. A partial hydrate writes only the changed rows, so
     * an unchanged row keeps an older SHA. Each row of the table belongs to
     * the active projection of its Workspace: select the rows of a projection
     * by the Workspace's active SHA, not by this column.
     */
    projectionSha: text("projection_sha").notNull(),
    /**
     * A hash of each projected value of the unit (`hydrateUnitHash`). A
     * partial hydrate compares it with the new unit to find the changed
     * rows. Null before the first hydrate that sets it.
     */
    unitHash: text("unit_hash"),
    links: jsonb("links").$type<string[]>().notNull().default([]),
    claims: jsonb("claims")
      .$type<
        Array<{
          to: string
          predicate: string | null
          confidence: number | null
          validFrom: string | null
          validTo: string | null
          source: string | null
        }>
      >()
      .notNull()
      .default([]),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    /**
     * The source's own time of the last change of a mirror file
     * (`sourceUpdatedTime`), else the last commit time of the path; the
     * hydrate time when Git gives none.
     */
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("workspace_knowledge_units_workspace_id_path_uidx").on(
      t.workspaceId,
      t.path,
    ),
    index("workspace_knowledge_units_workspace_id_idx").on(t.workspaceId),
    index("workspace_knowledge_units_org_id_idx").on(t.orgId),
    orgIsolationPolicy(t.orgId),
  ],
)

const tsvector = customType<{ data: string }>({
  dataType: () => "tsvector",
})

/** The name of the HNSW index of the chunk embeddings, in half precision. */
export const KNOWLEDGE_VECTOR_INDEX =
  "workspace_knowledge_chunks_embedding_half_idx"
/** The type of the index's values; the search casts the embedding and the query to it, to order by the index. */
export const HALF_EMBEDDING = `halfvec(${EMBEDDING_DIMENSIONS})`
/** The index's expression and operator class (the schema here, and the concurrent build in runMigrations). */
export const HALF_EMBEDDING_INDEX = `("embedding"::${HALF_EMBEDDING}) halfvec_cosine_ops`

/** The org of a chunk for its full-text match; equal to `org_id` (byte equality). */
const chunkSearchOrg = sql`("org_id" COLLATE "C")`
/** The name of the full-text GIN index of the chunks, by org and Workspace. */
export const KNOWLEDGE_SEARCH_INDEX = "workspace_knowledge_chunks_search_ws_idx"
/**
 * Its columns (the schema here, and the concurrent build in runMigrations): the org and the Workspace under
 * `COLLATE "C"`, which no btree index holds, and the tsvector.
 */
export const KNOWLEDGE_SEARCH_INDEX_COLUMNS = `("org_id" COLLATE "C"), ("workspace_id" COLLATE "C"), "search"`
/**
 * The btree index of the chunks by org, Workspace and unit. Row-level security adds the org condition to each read of
 * the chunks as the app role. With the org in the same index as the unit, a test "does this unit have chunks" is an
 * index-only scan. Without the org there, each test also read the row of the chunk in the table (CTX-1708).
 */
export const KNOWLEDGE_UNIT_INDEX = "workspace_knowledge_chunks_org_unit_idx"
/** Its columns (the schema here, and the concurrent build in runMigrations). */
export const KNOWLEDGE_UNIT_INDEX_COLUMNS = `"org_id", "workspace_id", "unit_id"`

/**
 * Search chunks of the active projection's knowledge units (ADR-051). A row
 * stays across projection SHAs while its unit still has that chunk, so an
 * unchanged chunk is never written again. The activation transaction inserts
 * new chunks and deletes gone ones. `unit_id` has no foreign key: units are
 * replaced in that transaction, and a new chunk copies the embedding of an
 * old chunk with the same hash before the old one goes.
 */
export const workspaceKnowledgeChunks = pgTable.withRLS(
  "workspace_knowledge_chunks",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    unitId: text("unit_id").notNull(),
    /** SHA-256 of the embedding model id and `text`. */
    chunkHash: text("chunk_hash").notNull(),
    /** Index among the chunks of the unit with the same hash. */
    occurrence: integer("occurrence").notNull(),
    orgId: text("org_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    /** 1-based file lines, inclusive. */
    startLine: integer("start_line").notNull(),
    endLine: integer("end_line").notNull(),
    /** Title and heading path, then the section text. */
    text: text("text").notNull(),
    search: tsvector("search")
      .notNull()
      .generatedAlwaysAs(sql`to_tsvector('english', "text")`),
    /** Null until embedded. */
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMENSIONS }),
  },
  (t) => [
    primaryKey({
      columns: [t.workspaceId, t.unitId, t.chunkHash, t.occurrence],
    }),
    index("workspace_knowledge_chunks_workspace_id_hash_idx").on(
      t.workspaceId,
      t.chunkHash,
    ),
    // Also serves each read of the chunks by org only, as the old index on the org did.
    index(KNOWLEDGE_UNIT_INDEX).using(
      "btree",
      sql.raw(KNOWLEDGE_UNIT_INDEX_COLUMNS),
    ),
    // The org and the Workspace under `COLLATE "C"` (btree_gin) and the
    // tsvector: the full-text match of workspaceKnowledgeChunkSearch, one
    // Workspace at a time. No other index has them under that collation, so
    // whatever the statistics, no btree serves the match, and it reads only
    // the matches of the Workspace (CTX-1380). runMigrations builds it
    // concurrently (knowledge-indexes.ts), as no migration can.
    index(KNOWLEDGE_SEARCH_INDEX).using(
      "gin",
      sql.raw(KNOWLEDGE_SEARCH_INDEX_COLUMNS),
    ),
    // The embeddings in half precision: half the pages of a cold walk, no loss
    // of recall measured (CTX-1380). runMigrations builds it concurrently
    // (knowledge-indexes.ts), as no migration can.
    index(KNOWLEDGE_VECTOR_INDEX).using("hnsw", sql.raw(HALF_EMBEDDING_INDEX)),
    orgIsolationPolicy(t.orgId),
  ],
)

/**
 * The keys and tsvectors of the session org's chunks, for the full-text match
 * of the knowledge search (ADR-042, revision 2026-11-18). `tsvector @@ tsquery`
 * is not leakproof, so Postgres does not use the GIN index for it on a table
 * whose RLS policy applies to the role. The view reads the table as its owner,
 * to whom the policy does not apply, and filters by the policy's condition,
 * on `org_id COLLATE "C"`: only `KNOWLEDGE_SEARCH_INDEX` holds
 * the org that way, so one GIN scan serves the org and the match together.
 * `provisionAppRole` leaves the app role SELECT only on views, and the check
 * option keeps any write through the view in the session's org.
 *
 * The view is not a security barrier (the index needs that), so a function in
 * a query over it can see rows of other orgs before the org filter. Only
 * `lexicalCandidates` reads it, with built-in operators only.
 */
export const workspaceKnowledgeChunkSearch = pgView(
  "workspace_knowledge_chunk_search",
  {
    workspaceId: text("workspace_id").notNull(),
    unitId: text("unit_id").notNull(),
    chunkHash: text("chunk_hash").notNull(),
    occurrence: integer("occurrence").notNull(),
    search: tsvector("search").notNull(),
  },
)
  .with({ checkOption: "cascaded" })
  .as(
    sql`SELECT workspace_id, unit_id, chunk_hash, occurrence, search FROM workspace_knowledge_chunks WHERE ${orgCondition(chunkSearchOrg)}`,
  )

export const orgMemberPreferences = pgTable.withRLS(
  "org_member_preferences",
  {
    userId: text("user_id").notNull(),
    orgId: text("org_id").notNull(),
    lastUsedWorkspaceId: text("last_used_workspace_id").references(
      () => workspaces.id,
      { onDelete: "set null" },
    ),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.orgId] }),
    orgIsolationPolicy(t.orgId),
  ],
)

/** Job id → commit SHA so a crash after push is idempotent on the remote. */
export const workspaceWriteJobs = pgTable.withRLS(
  "workspace_write_jobs",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    desiredSha: text("desired_sha"),
    commitSha: text("commit_sha"),
    generation: integer("generation").notNull(),
    status: text("status").notNull().default("queued"),
    payload: jsonb("payload").$type<{
      bootstrapBinding?: UnbornBootstrapBinding
      revision?: WorkspaceRevision
      planning?: WorkspaceWritePlanning
      workflowRunId?: string
      semanticHandoff?: WorkspaceSemanticHandoff
      knowledgePaths?: Record<string, string>
      previousSha?: string
      extraction?: Record<string, unknown>
      ingest?: IngestPublishSource
      mirror?: ConnectorMirrorSource
      linkAction?: "link" | "unlink"
      linkGitUrl?: string
      retractRepositoryUrl?: string
      retractSourcePath?: string
      /**
       * Only on rows of kind `github_repository_rename` (CTX-1752): the
       * repository URLs before the rename and the `owner/name` after it.
       */
      renameFromUrls?: string[]
      renameToRepository?: string
      /** The GitHub id of the renamed repository. */
      renameRepositoryId?: number
      /** The GitHub connection of the installation that sent the webhook. */
      renameConnectionId?: string
      /** The old URLs and the new name that the plan applied. */
      renameAppliedFromUrls?: string[]
      renameAppliedToRepository?: string
      /** Why the job failed, when it failed for a known reason. */
      failureReason?: string
      displayName?: string
      defaultBranch?: string
      jobWorkspaceUrl?: string
      conflictParentSha?: string | null
      remoteTipSha?: string | null
      mergeFiles?: GitFileChange[]
      mergeDeletePaths?: string[]
      unchangedFiles?: WriteJobUnchangedFiles
      /** Only on rows of kind `upgrade` (ADR-053). */
      upgrade?: WorkspaceUpgradePayload
    } | null>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("workspace_write_jobs_workspace_id_idx").on(t.workspaceId),
    index("workspace_write_jobs_workspace_id_status_idx").on(
      t.workspaceId,
      t.status,
    ),
    index("workspace_write_jobs_org_id_idx").on(t.orgId),
    orgIsolationPolicy(t.orgId),
  ],
)

/** Compact projection of completed write results; kept off the hot workspace row. */
export const workspaceKnowledgePathState = pgTable.withRLS(
  "workspace_knowledge_path_state",
  {
    workspaceId: text("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull(),
    revision: jsonb("revision").$type<WorkspaceRevision>().notNull(),
    paths: jsonb("paths").$type<Record<string, string>>().notNull(),
  },
  (t) => [orgIsolationPolicy(t.orgId)],
)

export const workspaceSandboxInstances = pgTable.withRLS(
  "workspace_sandbox_instances",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    orgId: text("org_id").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id"),
    desiredUrl: text("desired_url"),
    desiredGeneration: integer("desired_generation"),
    desiredSha: text("desired_sha"),
    provider: text("provider"),
    providerSandboxId: text("provider_sandbox_id"),
    image: text("image"),
    revision: jsonb("revision").$type<WorkspaceRevision>(),
    latestSnapshotId: text("latest_snapshot_id"),
    latestRunId: text("latest_run_id"),
    state: text("state").notNull().default("live"),
    lastHeartbeatAt: timestamp("last_heartbeat_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("workspace_sandbox_instances_workspace_id_idx").on(t.workspaceId),
    index("workspace_sandbox_instances_conversation_id_idx").on(
      t.conversationId,
    ),
    index("workspace_sandbox_instances_org_id_idx").on(t.orgId),
    uniqueIndex("workspace_sandbox_instances_live_job_workspace_uidx")
      .on(t.workspaceId)
      .where(
        sql`${t.kind} = 'job' and ${t.state} in ('live', 'destroy_failed')`,
      ),
    orgIsolationPolicy(t.orgId),
  ],
)

/**
 * The GitHub read tokens of sandbox runs (conversation turns and ingest
 * shards), encrypted, so that the turn end or the sweep can revoke each.
 */
export const workspaceSandboxGitTokens = pgTable.withRLS(
  "workspace_sandbox_git_tokens",
  {
    sandboxId: text("sandbox_id").primaryKey(),
    orgId: text("org_id").notNull(),
    tokenCiphertext: text("token_ciphertext").notNull(),
    mintedAt: timestamp("minted_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
  },
  (t) => [orgIsolationPolicy(t.orgId)],
)

/**
 * Durable first connector-target Workspace per org (source repo created_at, id).
 * Used by migration export assignment; not recomputed from random Workspace rows.
 */
export const workspaceRepositoryCommits = pgTable.withRLS(
  "workspace_repository_commits",
  {
    orgId: text("org_id").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sha: text("sha").notNull(),
    committedAt: timestamp("committed_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    authorName: text("author_name").notNull(),
    /** The GitHub login of the author. `""`: no GitHub user. `null`: not read yet. */
    authorLogin: text("author_login"),
    subject: text("subject").notNull(),
    htmlUrl: text("html_url"),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.sha] }),
    index("workspace_repository_commits_workspace_committed_at_idx").on(
      t.workspaceId,
      t.committedAt,
    ),
    index("workspace_repository_commits_org_id_idx").on(t.orgId),
    orgIsolationPolicy(t.orgId),
  ],
)

export const workspaceCommitProjections = pgTable.withRLS(
  "workspace_commit_projections",
  {
    workspaceId: text("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull(),
    headSha: text("head_sha"),
    backfillStatus: text("backfill_status").notNull().default("pending"),
    backfilledSince: timestamp("backfilled_since", {
      withTimezone: true,
      mode: "date",
    }),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("workspace_commit_projections_org_id_idx").on(t.orgId),
    orgIsolationPolicy(t.orgId),
  ],
)

export const orgFirstWorkspaces = pgTable.withRLS(
  "org_first_workspaces",
  {
    orgId: text("org_id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    sourceRepositoryId: text("source_repository_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [orgIsolationPolicy(t.orgId)],
)
