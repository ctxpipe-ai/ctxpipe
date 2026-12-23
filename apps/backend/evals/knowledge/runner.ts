import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import { sql } from "drizzle-orm"
import { z } from "zod"

import { withOrgDbContext } from "../../src/db/client.js"
import { workspaceRevisionSchema } from "../../src/domain/workspaces/revision.js"
import { workspaceRootPath } from "../../src/domain/workspaces/root-path.js"
import {
  KNOWLEDGE_PROJECTION_CODE_VERSION,
  parseKnowledgeProjectionVersion,
} from "../../src/knowledge-plane/change-set.js"
import { ORCHESTRATOR_DEFAULTS } from "../../src/knowledge-reader/orchestrator.js"
import { planeKnowledgeReader } from "../../src/knowledge-reader/plane-reader.js"
import { resolveCallWorkspace } from "../../src/mcp/framework/call-workspace.js"
import { McpToolError } from "../../src/mcp/framework/tool-errors.js"
import { followLinksInputShape } from "../../src/mcp/tools/follow-links.js"
import {
  SEARCH_PAGE_LIMIT,
  searchKnowledgePage,
  withPageLinks,
} from "../../src/mcp/tools/search-knowledge.js"
import {
  getKnowledgeState,
  type KnowledgeHead,
  readyKnowledgeHeads,
} from "../../src/models/knowledge-state.js"
import { getWorkspaceById } from "../../src/models/workspaces.js"
import { type Dataset, datasetSchema, type Question } from "./dataset.js"
import {
  callCountsSchema,
  type ModelCalls,
  type RecordedCall,
  recordedCallSchema,
} from "./model-calls.js"

/*
 * One eval run (ADR-069 decision 7): each question of the dataset, through
 * the plane reader of the tools (`planeKnowledgeReader`). The baseline arm
 * comes only from the stored answers of an earlier run, which got the same
 * Workspace, at the frozen SHA of the corpus, the same question and the same
 * request, so the comparison is fair.
 *
 * The agent-task level of ADR-069 decision 6 (CTX-1117) comes later. It
 * reads the answers of `answers.jsonl`, or it adds one more step to `ask`.
 */

/**
 * The two arms (a CTO decision): the baseline, which is the old stack, and
 * the knowledge plane. Only the plane has Jev's p(answers) as its score and
 * gives the claims between the top results. The old stack is gone
 * (CTX-1713): the baseline arm comes
 * only from the stored answers of an earlier run (`--baseline-from`), and a
 * run with none has the plane only.
 */
export const ARMS = ["legacy", "plane"] as const
export type Arm = (typeof ARMS)[number]

export const ARM_NAMES: Record<Arm, string> = {
  legacy: "baseline: old stack (Postgres + FalkorDB), stored answers",
  plane: "knowledge plane (ClickHouse + Jev)",
}

/** A bad setup of a command: the command exits with 2, before any model call. */
export class SetupError extends Error {}

/** The Workspace of a corpus fixture id, in the database of the run. */
export const targetsSchema = z.record(
  z.string(),
  z.strictObject({
    orgId: z.string().min(1),
    orgSlug: z.string().min(1),
    workspace: z.string().min(1),
  }),
)
export type Targets = z.infer<typeof targetsSchema>

/** The settings of the retrieval loop that a run can change. */
export type Settings = Partial<
  Record<keyof typeof ORCHESTRATOR_DEFAULTS, number>
>

/**
 * Parse the `name=value` override of `ORCHESTRATOR_DEFAULTS`. A run changes
 * one setting (ADR-069 decision 7), so that the report shows the effect of
 * that change only.
 */
export function parseSettings(values: readonly string[]): Settings {
  if (values.length > 1)
    throw new Error("A run changes one setting. Give --set one time only.")
  const settings: Settings = {}
  for (const value of values) {
    const [name, number] = value.split("=")
    if (!name || !Object.hasOwn(ORCHESTRATOR_DEFAULTS, name))
      throw new Error(
        `Unknown setting "${name}". Use one of: ${Object.keys(ORCHESTRATOR_DEFAULTS).join(", ")}.`,
      )
    const parsed = Number(number)
    if (!Number.isFinite(parsed))
      throw new Error(`The setting ${name} needs a number.`)
    settings[name as keyof Settings] = parsed
  }
  return settings
}

/** Apply `settings` to the loop. Call the result to restore the defaults. */
export function applySettings(settings: Settings): () => void {
  const before = { ...ORCHESTRATOR_DEFAULTS }
  Object.assign(ORCHESTRATOR_DEFAULTS, settings)
  return () => {
    Object.assign(ORCHESTRATOR_DEFAULTS, before)
  }
}

/** A call that failed: the kind of the failure, and its latency. */
const callFailureSchema = z.object({
  error: z.string(),
  latencyMs: z.number(),
  /** As in a ranked answer. */
  quietMs: z.number().optional(),
})

const rankedSchema = z.object({
  refs: z.array(z.string()),
  scores: z.array(z.number()),
  partialReason: z.string().optional(),
  latencyMs: z.number(),
  /**
   * The quiet time before the call, in ms: only on the first search and the
   * first `follow_links` of each arm (check 7). Absent in a run from before
   * CTX-1518.
   */
  quietMs: z.number().optional(),
})

/**
 * The first page of `search_knowledge` for the search, as a client gets it
 * with the default limit (without the cursor). The regression checks read
 * it. Absent in a run from before CTX-1518.
 */
const searchPageSchema = z.looseObject({
  hits: z.array(
    z.looseObject({
      ref: z.string(),
      title: z.string().nullable(),
      /** The best chunk, only in a run from before the full passages. */
      snippet: z.string().optional(),
    }),
  ),
})
export type SearchPage = z.infer<typeof searchPageSchema>

/** The answer of one arm to one question (`answers.jsonl`). */
const armAnswerSchema = z.object({
  arm: z.enum(ARMS),
  question: z.string(),
  search: z.union([
    rankedSchema.extend({
      page: searchPageSchema.optional(),
      /**
       * The stored text of the best chunk of each hit of `page`. Absent in a
       * run whose page has it as `snippet`.
       */
      bestChunks: z.array(z.string()).optional(),
    }),
    callFailureSchema,
  ]),
  /** Only for a question with seeds. */
  related: z
    .union([
      rankedSchema.extend({
        /**
         * The refs of the results that are high-degree units of the corpus
         * (`highDegreeUnits`), for the hub check. Absent in a run from before
         * CTX-1518.
         */
        hubs: z.array(z.string()).optional(),
        /**
         * The claims between the top results (ADR-068 decision 4). Absent
         * in a run from before CTX-1720, which gave positions.
         */
        claims: z
          .array(
            z.object({
              from: z.string(),
              to: z.string(),
              predicate: z.string(),
              by: z.enum(["edge", "reading"]),
              confidence: z.number(),
              /**
               * The time window of a stored claim (check 9). Absent in a run
               * from before CTX-1754.
               */
              validFrom: z.string().nullable().optional(),
              validTo: z.string().nullable().optional(),
            }),
          )
          .optional(),
      }),
      callFailureSchema,
    ])
    .optional(),
  /** In a replay, `calls.missing` counts the calls that the recording lacks. */
  calls: callCountsSchema,
})
export type ArmAnswer = z.infer<typeof armAnswerSchema>

/** The facts of a run, for the report and for `rescore` (`manifest.json`). */
const manifestSchema = z.object({
  datasetVersion: z.string(),
  splits: z.array(z.enum(["dev", "holdout"])),
  /** The time of the run. Only a record: no request holds it. */
  now: z.iso.datetime(),
  settings: z.record(z.string(), z.number()),
  /** The effective settings of the loop. */
  loop: z.object({ keepAt: z.number() }).catchall(z.number()),
  /**
   * The time budget of the product (`timeBudgetMs`), in ms. The report shows
   * each answer that is over it. Absent in a run from before 2026-11-22.
   */
  productBudgetMs: z.number().optional(),
  /**
   * The quiet time that the run waits before the first search and the first
   * `follow_links` of each arm, in ms (check 7). Absent in a run from before
   * CTX-1518.
   */
  quietMs: z.number().optional(),
  /**
   * `reuse`: a run with `--reuse-from`. It reuses the recorded answer of each
   * model request of that folder, and sends only the other requests.
   */
  mode: z.enum(["live", "replay", "reuse"]),
  /**
   * The run folder whose answers of the old stack the run reused
   * (`--baseline-from`). Absent when the run ran the old stack.
   */
  baselineFrom: z.string().optional(),
  /** With `reuse`: the folder, the calls that it answered, and the calls sent. */
  reuse: z
    .object({ from: z.string(), reused: z.number(), live: z.number() })
    .optional(),
  /**
   * Replay only (`--unrecorded-yes`): the p(yes) of each Jev question that no
   * recorded call asked. Absent: such a call misses.
   */
  unrecordedYes: z.number().optional(),
  /**
   * The projection version of the plane store of each corpus, by corpus id
   * (`knowledge_state`). Absent in a run from before CTX-1594.
   */
  projectionVersions: z.record(z.string(), z.string()).optional(),
  capUsd: z.number(),
  spentUsd: z.number(),
  stopped: z.boolean(),
})
export type Manifest = z.infer<typeof manifestSchema>

/** The kind of a failure, for the answer. */
function failure(error: unknown): string {
  if (error instanceof McpToolError) return error.code
  return error instanceof Error ? error.name : "unknown"
}

const relatedInput = z.object(followLinksInputShape)

/**
 * The org and the Workspace of a corpus, the SHA that the hydrate publishes
 * and the plane serves, and the head of the plane at that SHA.
 */
type EvalTarget = {
  org: { id: string; slug: string }
  workspace: { id: string; slug: string }
  /** The branch and the frozen SHA that the plane serves. */
  served: { branch: string; sha: string }
  /** The high-degree units of the corpus (`highDegreeUnits`). */
  hubs: ReadonlySet<string>
  head: KnowledgeHead
  /** The projection version of the plane store (`knowledge_state`). */
  projectionVersion: string
}

/**
 * The Workspace of each corpus. The hydrate and the plane must serve the
 * frozen SHA of the corpus, the SHA of the stored baseline answers, so that
 * both arms read the same context repo that the gold labels describe
 * (ADR-069 decision 4).
 */
async function resolveWorkspaces(
  dataset: Dataset,
  targets: Targets,
): Promise<Map<string, EvalTarget>> {
  const resolved = new Map<string, EvalTarget>()
  for (const corpus of dataset.corpora) {
    const target = targets[corpus.workspace]
    if (!target)
      throw new Error(
        `The targets file has no Workspace for ${corpus.workspace}.`,
      )
    const org = { id: target.orgId, slug: target.orgSlug }
    const workspace = await resolveCallWorkspace(org, target.workspace)
    const head = (await readyKnowledgeHeads(org.id, [workspace.id])).get(
      workspace.id,
    )
    const plane = head?.sha
    const { sha, root } = corpus.contextRepo
    if (workspace.served?.sha !== sha || !head || plane !== sha)
      throw new Error(
        `Workspace ${workspace.slug} must serve the frozen SHA ${sha} of ${corpus.id}. The hydrate publishes ${workspace.served?.sha ?? "nothing"}, and the plane serves ${plane ?? "nothing"}.`,
      )
    // The gold paths are relative to the root of the corpus, as the tools
    // give the paths of the Workspace. The hydrate and the plane must serve
    // that root: a failed projection after a change of the root keeps the
    // earlier one.
    const record = await withOrgDbContext(org.id, () =>
      getWorkspaceById(workspace.id, org.id),
    )
    const state = await getKnowledgeState({
      orgId: org.id,
      workspaceId: workspace.id,
    })
    const projectionVersion = state?.projectionVersion ?? null
    const projection = projectionVersion
      ? parseKnowledgeProjectionVersion(projectionVersion)
      : null
    // A store of another code version, or of a version in an older form,
    // does not hold the changes that need a new projection. The run would
    // mix them with the change that it measures (CTX-1594).
    if (
      !projectionVersion ||
      projection?.code !== KNOWLEDGE_PROJECTION_CODE_VERSION
    )
      throw new SetupError(
        `The plane store of Workspace ${workspace.slug} (${corpus.id}) has projection version ${projection?.code ?? "unknown"}, and the code has projection version ${KNOWLEDGE_PROJECTION_CODE_VERSION}. Run \`hydrate\` of the dataset with this code first: \`factory eval knowledge:hydrate\` or \`bun evals/knowledge/cli.ts hydrate --dataset DATASET.json --out DIR\`.`,
      )
    const roots = {
      workspace: workspaceRootPath(record),
      hydrate: workspaceRootPath(
        workspaceRevisionSchema.safeParse(record?.activeRevision).data,
      ),
      plane: projection.root,
    }
    if (Object.values(roots).some((served) => served !== root))
      throw new Error(
        `Workspace ${workspace.slug} must serve the root "${root}" of ${corpus.id}. The Workspace has "${roots.workspace}", the hydrate publishes "${roots.hydrate}", and the plane serves "${roots.plane}".`,
      )
    resolved.set(corpus.id, {
      org,
      workspace: { id: workspace.id, slug: workspace.slug },
      served: { branch: workspace.served.branch, sha },
      head,
      hubs: await highDegreeUnits(org.id, workspace.id),
      projectionVersion,
    })
  }
  return resolved
}

/**
 * The paths of the high-degree units of a Workspace, for the hub check
 * (CTX-1135): an out-degree (links and claims) of at least 10, and at or
 * above the 99th percentile of the units. The degree comes from the units
 * that the hydrate publishes at the frozen SHA in Postgres: a fact of the
 * corpus, the same for both arms.
 */
export async function highDegreeUnits(
  orgId: string,
  workspaceId: string,
): Promise<Set<string>> {
  const result = await withOrgDbContext(orgId, (db) =>
    db.execute<{ path: string }>(sql`
      WITH degrees AS (
        SELECT path, jsonb_array_length(links) + jsonb_array_length(claims) AS degree
        FROM workspace_knowledge_units
        WHERE org_id = ${orgId} AND workspace_id = ${workspaceId}
      )
      SELECT path FROM degrees
      WHERE degree >= greatest(10, (
        SELECT percentile_disc(0.99) WITHIN GROUP (ORDER BY degree) FROM degrees
      ))
    `),
  )
  return new Set(result.rows.map((row) => row.path))
}

/**
 * Run each question of `questions` through the plane, one after the other,
 * so that each latency is the latency of one request. Stops at the spend
 * cap of `calls`; the answer that the cap stopped is not kept. The old
 * stack does not run: with `baseline`, each question gets its stored answer
 * of the old stack.
 * Also gives the projection version of the plane store of each corpus, by
 * corpus id.
 */
export async function runEval(input: {
  dataset: Dataset
  questions: readonly Question[]
  targets: Targets
  calls: ModelCalls
  /** The quiet time before the first call of each kind of each arm. */
  quietMs: number
  /** The stored answers of the old stack, by question id. */
  baseline?: ReadonlyMap<string, ArmAnswer>
}): Promise<{
  answers: ArmAnswer[]
  projectionVersions: Record<string, string>
}> {
  const { calls } = input
  const workspaces = await resolveWorkspaces(input.dataset, input.targets)
  const projectionVersions = Object.fromEntries(
    [...workspaces].map(([corpus, target]) => [
      corpus,
      target.projectionVersion,
    ]),
  )
  const quiet = quietTimer(input.quietMs)
  const answers: ArmAnswer[] = []
  for (const question of input.questions) {
    const target = workspaces.get(question.corpus)
    if (!target) throw new Error(`No Workspace for ${question.corpus}.`)
    const stored = input.baseline?.get(question.id)
    if (stored) answers.push(stored)
    const reader = planeKnowledgeReader({
      heads: new Map([[target.workspace.id, target.head]]),
    })
    calls.begin("plane", question.id)
    const answer = await ask(reader, question, target, quiet)
    await calls.settle()
    const counts = calls.end()
    if (calls.stopped) return { answers, projectionVersions }
    answers.push({
      arm: "plane",
      question: question.id,
      ...answer,
      calls: counts,
    })
  }
  return { answers, projectionVersions }
}

/**
 * The quiet time of check 7 (CTX-1043: a first call after a quiet time took
 * 40 s on the old stack). Before the first search and the first
 * `follow_links` of each arm, `before` waits until no call of the run has
 * ended for `quietMs`, and gives the quiet time. Then the Postgres pool
 * closes its idle connections (30 s, `src/db/client.ts`), and the next call
 * opens them again, as after a quiet time in production. The caches of the
 * stores stay warm.
 */
function quietTimer(quietMs: number) {
  let lastEnd = performance.now()
  const first = new Set<string>()
  return {
    async before(call: string): Promise<{ quietMs?: number }> {
      if (first.has(call)) return {}
      first.add(call)
      // A timer can fire a fraction of a millisecond early.
      let quiet = performance.now() - lastEnd
      while (quiet < quietMs) {
        await sleep(Math.ceil(quietMs - quiet))
        quiet = performance.now() - lastEnd
      }
      return { quietMs: quiet }
    },
    after() {
      lastEnd = performance.now()
    },
  }
}

/** The search, then `follow_links` from the seeds, of one question. */
async function ask(
  reader: ReturnType<typeof planeKnowledgeReader>,
  question: Question,
  target: EvalTarget,
  quiet: ReturnType<typeof quietTimer>,
): Promise<Pick<ArmAnswer, "search" | "related">> {
  let quietBefore = await quiet.before("plane search")
  let started = performance.now()
  let search: ArmAnswer["search"]
  try {
    const result = await reader.search({
      orgId: target.org.id,
      workspaceIds: [target.workspace.id],
      query: question.text,
      // The most that a search gives: search recall@50 reads all of it.
      limit: 50,
      openings: true,
      ...(question.updatedAfter
        ? { updatedAfter: new Date(question.updatedAfter) }
        : {}),
    })
    const latencyMs = performance.now() - started
    quiet.after()
    const page = searchKnowledgePage({
      hits: await withPageLinks(
        {
          orgId: target.org.id,
          heads: [{ workspaceId: target.workspace.id, ...target.head }],
        },
        result.hits,
        { offset: 0, limit: SEARCH_PAGE_LIMIT },
      ),
      query: question.text,
      workspace: { ...target.workspace, served: target.served },
      partialReason: result.partialReason,
      offset: 0,
      limit: SEARCH_PAGE_LIMIT,
    })
    search = {
      refs: result.hits.map((hit) => hit.path),
      scores: result.hits.map((hit) => hit.score),
      ...(result.partialReason ? { partialReason: result.partialReason } : {}),
      latencyMs,
      ...quietBefore,
      page,
      bestChunks: page.hits.map(
        ({ ref }) =>
          result.hits.find((hit) => hit.path === ref)?.passages[0].text ?? "",
      ),
    }
  } catch (error) {
    search = {
      error: failure(error),
      latencyMs: performance.now() - started,
      ...quietBefore,
    }
    quiet.after()
  }
  if (!question.seeds) return { search }
  quietBefore = await quiet.before("plane follow_links")
  started = performance.now()
  let related: ArmAnswer["related"]
  try {
    const ranking = await reader.related({
      org: target.org,
      workspace: target.workspace,
      input: relatedInput.parse({
        workspace: target.workspace.slug,
        seeds: question.seeds,
        query: question.text,
        // A seed can hold one of the positions. The traversal recall
        // counts only the gold documents that are not seeds.
        includeSeeds: true,
      }),
    })
    const latencyMs = performance.now() - started
    quiet.after()
    related = {
      refs: ranking.results.map((result) => result.ref),
      scores: ranking.results.map((result) => result.score),
      hubs: ranking.results
        .map((result) => result.ref)
        .filter((ref) => target.hubs.has(ref)),
      ...(ranking.claims
        ? {
            claims: ranking.claims.map((claim) => ({
              from: claim.from,
              to: claim.to,
              predicate: claim.predicate,
              by: claim.by,
              confidence: claim.confidence,
              ...(claim.by === "edge"
                ? { validFrom: claim.validFrom, validTo: claim.validTo }
                : {}),
            })),
          }
        : {}),
      ...(ranking.partialReason
        ? { partialReason: ranking.partialReason }
        : {}),
      latencyMs,
      ...quietBefore,
    }
  } catch (error) {
    related = {
      error: failure(error),
      latencyMs: performance.now() - started,
      ...quietBefore,
    }
    quiet.after()
  }
  return { search, related }
}

/** Write `value` as indented JSON. */
export const writeJson = (file: string, value: unknown) =>
  writeFile(file, `${JSON.stringify(value, null, 2)}\n`)

/** Read a JSON file. */
export const readJson = async (file: string): Promise<unknown> =>
  JSON.parse(await readFile(file, "utf8"))

const jsonl = (rows: readonly unknown[]) =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("")

const readJsonl = async <T>(file: string, schema: z.ZodType<T>) =>
  (await readFile(file, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => schema.parse(JSON.parse(line)))

/**
 * The run folder: `manifest.json`, the dataset and the targets of the run,
 * `answers.jsonl` (the arm outputs) and `calls.jsonl` (each model request
 * and its raw answer).
 */
export async function writeRun(
  folder: string,
  run: {
    manifest: Manifest
    dataset: Dataset
    targets: Targets
    answers: readonly ArmAnswer[]
    calls: readonly RecordedCall[]
  },
): Promise<void> {
  await mkdir(folder, { recursive: true })
  await writeJson(join(folder, "manifest.json"), run.manifest)
  await writeJson(join(folder, "dataset.json"), run.dataset)
  await writeJson(join(folder, "targets.json"), run.targets)
  await writeFile(join(folder, "answers.jsonl"), jsonl(run.answers))
  await writeFile(join(folder, "calls.jsonl"), jsonl(run.calls))
}

/** A run folder, as `readRun` reads it. */
export type StoredRun = Awaited<ReturnType<typeof readRun>>

/** A run folder that an option of a run names, with its content. */
export type RunFolder = { folder: string; run: StoredRun }

/** Read and check a run folder that `writeRun` wrote. */
export async function readRun(folder: string) {
  return {
    manifest: manifestSchema.parse(
      await readJson(join(folder, "manifest.json")),
    ),
    dataset: datasetSchema.parse(await readJson(join(folder, "dataset.json"))),
    targets: targetsSchema.parse(await readJson(join(folder, "targets.json"))),
    answers: await readJsonl(join(folder, "answers.jsonl"), armAnswerSchema),
    calls: await readJsonl(join(folder, "calls.jsonl"), recordedCallSchema),
  }
}
