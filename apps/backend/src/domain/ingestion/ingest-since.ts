import { sql } from "drizzle-orm"

import { documentClass } from "../../../ingest-skills/instruction-areas/scripts/documents.mjs"
import { getSystemDb } from "../../db/client.js"
import { openWorkflowNamespaceId } from "../../openworkflow/namespace.js"
import { unpackRoots } from "./ingestion-plan.js"
import {
  holdsDiscoveredRoots,
  INGESTION_V2_WORKFLOW_NAME,
} from "./ingestion-run.js"

/*
 * The base of a push run (CTX-2110, CTX-1101): the source SHA of the last
 * run that brought each Workspace of the run up to date, and what changed
 * since then. A push run skips the steps of a skill whose input did not
 * change (`IngestSkillPlan.reads`). Each step that a run skips keeps the
 * knowledge of the base: it writes no op and retracts nothing.
 */

/**
 * The record of a Workspace in the output of a run whose publish brought it
 * up to date with the run's SHA: the publish committed or had no change,
 * and withheld no file. A later push run takes the latest such run as its
 * base. The knowledge of a root or a repository-wide skill whose step
 * failed stays stale, so the next run runs it again.
 */
export type IngestCurrent = {
  /** The binding generation of the Workspace that the run published to. */
  generation: number
  /** The re-ingestion version of the bundle (`versions/`). */
  version: string
  /** The roots of the steps that failed. */
  partialRoots: string[]
  /** The repository-wide skills of the steps that failed. */
  partialSkills: string[]
}

type IngestBase = {
  runId: string
  sha: string
  /** Each root of the base run. */
  roots: Set<string>
  partialRoots: Set<string>
  partialSkills: Set<string>
}

/**
 * Why a push run has no base, as a fixed code for the run span: `no_base`
 * (no earlier run brought the Workspace up to date, or a later run published
 * to it with no `current` record, or at another generation or version),
 * `bases_differ` (the Workspaces of the run have different bases),
 * `no_roots` (the base run has no root list).
 */
type NoBase = "no_base" | "bases_differ" | "no_roots"

type BaseRow = {
  id: string
  sha: string
  current: IngestCurrent | null
  roots: string | null
}

/**
 * The base of the run `runId`: for each Workspace of `destinations`, the
 * latest earlier run of the source (not a shadow run) that published to the
 * Workspace or brought it up to date. That run must have `current` at the
 * same binding generation and the same re-ingestion version, and each
 * Workspace must have the same base. Else `none` gives the reason, and every
 * step runs. A later run that committed to the Workspace but has no
 * `current` (for example, it withheld a file) is the latest run, so it
 * ends the search: an older base would hide what that run changed.
 */
export async function findIngestBase(input: {
  orgId: string
  runId: string
  sourceUrl: string
  destinations: ReadonlyArray<{ workspaceId: string; generation: number }>
  version: string
}): Promise<IngestBase | { none: NoBase }> {
  const found: BaseRow[] = []
  for (const destination of input.destinations) {
    const result = await getSystemDb().execute<BaseRow>(sql`
      select base.id, base.input->>'sha' as sha, w.value->'current' as current,
        discovery.output->>'roots' as roots
      from openworkflow.workflow_runs me
      join openworkflow.workflow_runs base
        on base.namespace_id = me.namespace_id
        and base.workflow_name = ${INGESTION_V2_WORKFLOW_NAME}
        and base.status = 'completed'
        and base.input->>'orgId' = me.input->>'orgId'
        and base.input->>'shadow' = 'false'
        and lower(base.input->'source'->>'url') = ${input.sourceUrl.toLowerCase()}
        and (base.created_at, base.id) < (me.created_at, me.id)
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(base.output->'workspaces') = 'array'
          then base.output->'workspaces' else '[]'::jsonb end
      ) w
      left join lateral (
        select s.output from openworkflow.step_attempts s
        where s.namespace_id = base.namespace_id
          and s.workflow_run_id = base.id
          and ${holdsDiscoveredRoots(sql`s`)}
        order by s.created_at desc limit 1
      ) discovery on true
      where me.namespace_id = ${openWorkflowNamespaceId()}
        and me.id = ${input.runId}
        and me.input->>'orgId' = ${input.orgId}
        and w.value->>'workspaceId' = ${destination.workspaceId}
        and (
          jsonb_typeof(w.value->'published') = 'string'
          or w.value->'current' is not null
        )
      order by base.created_at desc, base.id desc
      limit 1
    `)
    const row = result.rows[0]
    if (
      !row?.current ||
      row.current.generation !== destination.generation ||
      row.current.version !== input.version
    )
      return { none: "no_base" }
    found.push(row)
  }
  const [first] = found
  if (!first?.current) return { none: "no_base" }
  if (found.some((row) => row.id !== first.id)) return { none: "bases_differ" }
  if (!first.roots) return { none: "no_roots" }
  return {
    runId: first.id,
    sha: first.sha,
    roots: new Set(unpackRoots(first.roots).map((r) => r.path)),
    partialRoots: new Set(
      found.flatMap((row) => row.current?.partialRoots ?? []),
    ),
    partialSkills: new Set(
      found.flatMap((row) => row.current?.partialSkills ?? []),
    ),
  }
}

type ChangeRoot = { path: string; manifests: string[]; evidence: string[] }

/**
 * What changed since the base, from the paths that differ between the base
 * SHA and the run's SHA. A root is unchanged when no changed path is in it
 * (a path in a deeper root belongs to that root) or in its manifests or
 * evidence, it was a root of the base run, and its steps did not fail in
 * the base run. The instructions changed when a changed path is a practice
 * document of the instruction-areas skill (`documentClass`, with the README
 * of each root of the run and of the base), when a root is new or removed,
 * or when an instruction-areas step failed in the base run.
 */
export function ingestChanges(input: {
  roots: readonly ChangeRoot[]
  paths: readonly string[]
  base: Pick<IngestBase, "roots" | "partialRoots" | "partialSkills">
}): { unchangedRoots: string[]; instructionsChanged: boolean } {
  const rootPaths = input.roots.map((r) => r.path)
  const changed = new Set<string>()
  for (const path of input.paths) {
    const owner = ownerRoot(path, rootPaths)
    if (owner !== null) changed.add(owner)
  }
  const paths = new Set(input.paths)
  const unchangedRoots = input.roots
    .filter(
      (root) =>
        !changed.has(root.path) &&
        ![...root.manifests, ...root.evidence].some((p) => paths.has(p)) &&
        input.base.roots.has(root.path) &&
        !input.base.partialRoots.has(root.path),
    )
    .map((root) => root.path)
  // The README of each root is a practice document (`selectDocuments`),
  // also of a root of the base that this run removed.
  const readmeFolders = new Set([".", ...rootPaths, ...input.base.roots])
  const current = new Set(rootPaths)
  const instructionsChanged =
    input.base.partialSkills.has("instruction-areas") ||
    rootPaths.some((path) => !input.base.roots.has(path)) ||
    [...input.base.roots].some((path) => !current.has(path)) ||
    input.paths.some((path) => documentClass(path, readmeFolders) !== null)
  return { unchangedRoots, instructionsChanged }
}

/** The deepest root that holds `path`; `.` holds each path. */
function ownerRoot(path: string, roots: readonly string[]): string | null {
  let owner: string | null = null
  for (const root of roots) {
    const holds = root === "." || path.startsWith(`${root}/`)
    if (
      holds &&
      (owner === null || owner === "." || root.length > owner.length)
    )
      owner = root
  }
  return owner
}
