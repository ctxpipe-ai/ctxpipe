import { sql } from "drizzle-orm"

import { documentClass } from "../../../ingest-skills/instruction-areas/scripts/documents.mjs"
import { getSystemDb } from "../../db/client.js"
import { openWorkflowNamespaceId } from "../../openworkflow/namespace.js"
import { unpackRoots } from "./ingestion-plan.js"
import { INGESTION_V2_WORKFLOW_NAME } from "./ingestion-run.js"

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
 * The base of the run `runId`: the latest earlier run of the source, not a
 * shadow run, that brought each Workspace of `destinations` up to date at
 * the same binding generation and the same re-ingestion version. `none`
 * gives the reason when there is no such run, or when the Workspaces have
 * different bases: then every step runs.
 */
export async function findIngestBase(input: {
  orgId: string
  runId: string
  sourceUrl: string
  destinations: ReadonlyArray<{ workspaceId: string; generation: number }>
  version: string
}): Promise<IngestBase | { none: string }> {
  const found: Array<{
    id: string
    sha: string
    current: IngestCurrent
    roots: string | null
  }> = []
  for (const destination of input.destinations) {
    const result = await getSystemDb().execute<{
      id: string
      sha: string
      current: IngestCurrent
      roots: string | null
    }>(sql`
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
        select output from openworkflow.step_attempts
        where namespace_id = base.namespace_id and workflow_run_id = base.id
          and step_name = 'discover-roots' and status = 'completed'
        order by created_at desc limit 1
      ) discovery on true
      where me.namespace_id = ${openWorkflowNamespaceId()}
        and me.id = ${input.runId}
        and me.input->>'orgId' = ${input.orgId}
        and w.value->>'workspaceId' = ${destination.workspaceId}
        and w.value->'current' is not null
        and (w.value->'current'->>'generation')::int = ${destination.generation}
        and w.value->'current'->>'version' = ${input.version}
      order by base.created_at desc, base.id desc
      limit 1
    `)
    const row = result.rows[0]
    if (!row)
      return {
        none: "No earlier run brought the Workspace up to date with this skill version",
      }
    found.push(row)
  }
  const [first] = found
  if (!first) return { none: "The run has no Workspace" }
  if (found.some((row) => row.id !== first.id))
    return { none: "The Workspaces of the run have different bases" }
  if (!first.roots) return { none: "The base run has no root list" }
  return {
    runId: first.id,
    sha: first.sha,
    roots: new Set(unpackRoots(first.roots).map((r) => r.path)),
    partialRoots: new Set(found.flatMap((row) => row.current.partialRoots)),
    partialSkills: new Set(found.flatMap((row) => row.current.partialSkills)),
  }
}

type ChangeRoot = { path: string; manifests: string[]; evidence: string[] }

/**
 * What changed since the base, from the paths that differ between the base
 * SHA and the run's SHA. A root is unchanged when no changed path is in it
 * (a path in a deeper root belongs to that root) or in its manifests or
 * evidence, it was a root of the base run, and its steps did not fail in
 * the base run. The instructions changed when a changed path is a practice
 * document of the instruction-areas skill (`documentClass`), when a root is
 * new, or when an instruction-areas step failed in the base run.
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
  // The README of each root is a practice document (`selectDocuments`).
  const readmeFolders = new Set([".", ...rootPaths])
  const instructionsChanged =
    input.base.partialSkills.has("instruction-areas") ||
    rootPaths.some((path) => !input.base.roots.has(path)) ||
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
