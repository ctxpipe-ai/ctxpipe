import { createHash } from "node:crypto"
import { gunzipSync, gzipSync } from "node:zlib"

import type { ReasoningEffort } from "../../retrieval/services/modelParams.js"
import { ORG_INGEST_SANDBOX_LIMIT } from "../workspaces/chat-lifecycle.js"
import { isDependencyListPart } from "../workspaces/layout.js"
import type { RootFile } from "./context-index.js"
import type { DiscoveredRoot } from "./discovered-roots.js"
import type { IngestModelTier } from "./ingest-opencode.js"
import type { IngestRootMap } from "./ingest-shard-runtime.js"

/*
 * The plan of an ingestion v2 run (ADR-052, concept section 2): how the
 * parent splits the source roots into shards, and which skill steps a shard
 * runs. The plan is a function of the source SHA and the skill bundle, so a
 * replayed run makes the same steps.
 */

/**
 * One shard takes at most this many roots (ADR-052, revision 2026-11-25).
 * Small shards let a large repository use more sandboxes at the same time.
 * A run records the value in its `discover-roots` output and gives it to
 * each shard, so a deploy that changes it does not move a root of a run in
 * progress to another shard.
 */
export const INGEST_SHARD_MAX_ROOTS = 5

/**
 * The shards of one run that run at the same time: the window of the parent
 * (ADR-052, revision 2026-11-25). A new shard starts when a shard ends. It
 * is the ingest sandbox limit of an org: one run never starts more shards
 * than the org has ingest sandboxes. Do not make it smaller while a run is in progress:
 * a replay then does not ask a shard that it started.
 */
export const INGEST_SHARD_WINDOW = ORG_INGEST_SANDBOX_LIMIT

/**
 * The root cap of a run: the recorded value, or 20 for a run that a release
 * before CTX-1621 planned (it recorded no value).
 */
export function plannedShardMaxRoots(recorded: number | undefined): number {
  return recorded ?? 20
}

/** The count of `roots` shards of a run. */
export function ingestShardCount(roots: number, maxRoots: number): number {
  return Math.ceil(roots / maxRoots)
}

export type IngestSkillPlan = {
  name: string
  /**
   * `first`: one step on the assembled ref before the root steps, which
   * the parent runs in the sandbox of shard 0; `root`:
   * one step for each root; `repository`: one step on the assembled ref
   * after `assemble`.
   */
  scope: "first" | "root" | "repository"
  /** `script`: a plain command; `model`: one OpenCode run. */
  run: "script" | "model"
  tier?: IngestModelTier
  /**
   * The reasoning effort of the model calls of the skill, below the effort
   * of its tier (`ingestStepEffort`). A skill that picks one value from a
   * short list and writes at most two sentences needs little reasoning
   * (CTX-2112).
   */
  effort?: ReasoningEffort
  /**
   * The skill pages by a cursor over its finite input (CTX-1487). Before
   * each page, the host runs the finder script of the skill
   * (`<skill>/scripts/<finder> <arguments> --count`): its count is the
   * length of the input, and the page loop of the skill has no page count.
   * A skill with no cursor has one page.
   */
  cursor?: { finder: string }
  /**
   * The finder of the cursor also decides if a model step starts its model
   * (CTX-1083, CTX-1801). Before the model, the host runs
   * `<skill>/scripts/<finder> <arguments> --gate`. When its last line is
   * `{"needsModel": false}`, the step makes no model call: the script has
   * written its counts to `patch.json`. A gate that fails starts the model.
   * `always`: no input can give the model work (no candidate). `push`: each
   * input is done already; a full run (`full` of the shard) runs the model,
   * so that it checks the done inputs again (`runsGate`).
   */
  gate?: "always" | "push"
  /**
   * The input of the skill, for the skip of a push run (CTX-2110,
   * CTX-1101): `root`, the files of its root; `instructions`, the practice
   * documents of the repository (`documentClass` of instruction-areas). A
   * push run skips the step when that input did not change since its base
   * (`ingestChanges`). A full run, and a run with no base, runs each step.
   */
  reads?: "root" | "instructions"
}

/**
 * The skills in their run order (ADR-052 section 6). A skill runs only when
 * the bundle holds it. `discover-roots` is not here: the parent runs it
 * first, and its result plans the root steps. A file that more than one root
 * can write is written only in a repository-wide step. So `dependencies`
 * also runs once on the assembled ref for the Stream files, and
 * `datasources-infra` runs only there: a root step could only link a store
 * file that exists already, and there is none on a first run. Its
 * repository-wide step links every root.
 */
const INGEST_SKILLS: readonly IngestSkillPlan[] = [
  // The repository unit, which every later step can link to.
  {
    name: "repository",
    scope: "first",
    run: "script",
    cursor: { finder: "repository.mjs" },
  },
  {
    name: "classify-kind",
    scope: "root",
    run: "model",
    tier: "fast",
    effort: "low",
    reads: "root",
  },
  {
    name: "apis",
    scope: "root",
    run: "model",
    tier: "medium",
    cursor: { finder: "find-apis.mjs" },
    gate: "push",
  },
  {
    name: "dependencies",
    scope: "root",
    run: "model",
    tier: "medium",
    cursor: { finder: "scan.mjs" },
    gate: "always",
    reads: "root",
  },
  // `libraries` writes shared files, so it runs on the assembled ref.
  {
    name: "libraries",
    scope: "repository",
    run: "script",
    cursor: { finder: "libraries.mjs" },
  },
  {
    name: "ownership",
    scope: "repository",
    run: "script",
    cursor: { finder: "ownership.mjs" },
  },
  {
    name: "feature-gates",
    scope: "repository",
    run: "script",
    cursor: { finder: "feature-gates.mjs" },
  },
  {
    name: "dependencies",
    scope: "repository",
    run: "model",
    tier: "medium",
    cursor: { finder: "scan.mjs" },
    gate: "always",
  },
  {
    name: "datasources-infra",
    scope: "repository",
    run: "model",
    tier: "medium",
    cursor: { finder: "find-stores.mjs" },
    gate: "push",
  },
  {
    name: "decisions",
    scope: "repository",
    run: "model",
    tier: "medium",
    cursor: { finder: "decisions.mjs" },
  },
  {
    name: "instruction-areas",
    scope: "repository",
    run: "model",
    tier: "medium",
    cursor: { finder: "documents.mjs" },
    reads: "instructions",
  },
]

/**
 * True when a step of `skill` runs the gate of its finder before the model:
 * a gate of `always` on each page, and a gate of `push` on the first page of
 * a run that is not full. A later page goes on with the work that the page
 * before it said `more` for: for example the claims of the roots that use
 * a store of a shared library (CTX-2109).
 */
export function runsGate(
  skill: IngestSkillPlan,
  step: { full: boolean; page: number },
): boolean {
  return (
    skill.gate === "always" ||
    (skill.gate === "push" && !step.full && step.page === 1)
  )
}

const DISCOVER_ROOTS_SKILL = "discover-roots"

/** The bundle skills of one scope, in run order. An unknown skill is an error. */
export function plannedIngestSkills(
  bundleSkills: readonly string[],
  scope: IngestSkillPlan["scope"],
): IngestSkillPlan[] {
  const known = new Set(INGEST_SKILLS.map((skill) => skill.name))
  const unknown = bundleSkills.filter(
    (name) => name !== DISCOVER_ROOTS_SKILL && !known.has(name),
  )
  if (unknown.length)
    throw new Error(
      `The ingest skill bundle has skills that the plan does not know: ${unknown.join(", ")}`,
    )
  const present = new Set(bundleSkills)
  return INGEST_SKILLS.filter(
    (skill) => skill.scope === scope && present.has(skill.name),
  )
}

/**
 * The skills of one scope that a run runs: the skills of the current bundle
 * that the run planned with (CTX-1503). A deploy can change the bundle while
 * the run is in progress. A skill that the deploy adds does not run, so no
 * step runs on a finished root or under the base of a running shard. A
 * skill that it removes stops. A run that was planned before the plan kept
 * the skill list (`planned` is undefined) runs each skill of the bundle.
 */
export function ingestRunSkills(
  bundleSkills: readonly string[],
  scope: IngestSkillPlan["scope"],
  planned: readonly string[] | undefined,
): IngestSkillPlan[] {
  return plannedIngestSkills(bundleSkills, scope).filter(
    (skill) => !planned || planned.includes(skill.name),
  )
}

/**
 * The root part of a root step name: `<label>~<hash>`. The label is the end
 * of the root path in safe ASCII, for a person who reads the run; the hash
 * of the full root makes it unique.
 */
function skillStepRootKey(root: string): string {
  const label = root.replace(/[^A-Za-z0-9._/-]/g, "_").slice(-40)
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 12)
  return `${label}~${hash}`
}

/**
 * The workflow step of one skill run:
 * `skill:<root key>:<skill>[.<page>]:<workspaceId>`, and `repository` in
 * place of the root key for a repository-wide skill (`root` null). The name
 * is always 1 to 200 printable ASCII characters, as the step commit trailer
 * must be. `page` counts the runs of a skill whose `patch.json` said `more`.
 */
export function skillStepName(
  root: string | null,
  skill: string,
  workspaceId: string,
  page = 1,
): string {
  const key = root === null ? "repository" : skillStepRootKey(root)
  return `skill:${key}:${skill}${page > 1 ? `.${page}` : ""}:${workspaceId}`
}

/**
 * The reasoning effort that the plan gives to the model calls of a step
 * (`skillStepName`), or undefined for the effort of the tier.
 */
export function ingestStepEffort(step: string): ReasoningEffort | undefined {
  const skill = parseSkillStepName(step)?.skill
  return INGEST_SKILLS.find((plan) => plan.name === skill)?.effort
}

/**
 * The root key (`repository` for a repository-wide skill) and the skill of a
 * step name (`skillStepName`), with no page; undefined for another step.
 */
export function parseSkillStepName(
  step: string,
): { key: string; skill: string } | undefined {
  const [prefix, key, skill] = step.split(":")
  if (prefix !== "skill" || !key || !skill) return undefined
  return { key, skill: skill.replace(/\.\d+$/, "") }
}

/**
 * The `--roots` file of each step: each root of the run and the context
 * files that the root's steps wrote, read from the step commits between the
 * pinned revision and the step base, without a part of a dependency list
 * (`isDependencyListPart`). The runtime adds the existing files of each root
 * (`withExistingRootFiles`).
 */
export function ingestRootMap(
  roots: ReadonlyArray<DiscoveredRoot & { unchanged?: true }>,
  stepFiles: ReadonlyArray<{ step: string; paths: string[] }>,
): IngestRootMap {
  const files = new Map(
    roots.map((r) => [skillStepRootKey(r.path), new Set<string>()]),
  )
  for (const { step, paths } of stepFiles) {
    const found = files.get(step.split(":")[1] ?? "")
    for (const path of found ? paths : [])
      if (!isDependencyListPart(path)) found?.add(path)
  }
  return {
    roots: roots.map((r) => ({
      path: r.path,
      manifests: r.manifests,
      evidence: r.evidence,
      files: [...(files.get(skillStepRootKey(r.path)) ?? [])].sort(),
      ...(r.unchanged ? { unchanged: true as const } : {}),
    })),
  }
}

/**
 * The root-to-file map with the existing package files of each root (ADR-052
 * section 6, revision 2026-10-29): a later ingest writes no new file for a
 * root whose file exists, so the map would else have no file for it.
 * `existing` comes from the step index (`rootFiles`). The files that this
 * run wrote come first: when this run wrote a package file of a root, no
 * other package file of that root goes into the map. Thus an old Service
 * file of a root that this run classified as a Library gets no claim.
 * When this run wrote no package file of a root and the root has more than
 * one old package file, no old file goes into the map, because the map
 * cannot know which one is current.
 */
export function withExistingRootFiles(
  map: IngestRootMap,
  existing: readonly RootFile[],
): IngestRootMap {
  return {
    roots: map.roots.map((root) => {
      const mine = existing.filter((file) => file.root === root.path)
      // Each file of `existing` is a package file.
      const written = mine.some((file) => root.files.includes(file.path))
      const added =
        written || mine.length > 1
          ? []
          : mine.map((file) => file.path).filter((p) => !root.files.includes(p))
      return { ...root, files: [...root.files, ...added].sort() }
    }),
  }
}

type PackedRoot = { path: string; manifests: string[]; evidence: string[] }

/** The root list in the `discover-roots` step output: gzip, then base64. */
export function packRoots(roots: readonly PackedRoot[]): string {
  return gzipSync(
    JSON.stringify(
      roots.map((r) => ({
        path: r.path,
        manifests: r.manifests,
        evidence: r.evidence,
      })),
    ),
  ).toString("base64")
}

/**
 * The packed list of the first roots that fit in `maxChars`, and the roots
 * that it leaves out. A step output keeps the packed list, so its size is
 * the limit, not a count of roots.
 */
export function packRootsWithin(
  roots: readonly PackedRoot[],
  maxChars: number,
): { packed: string; left: PackedRoot[] } {
  const packed = packRoots(roots)
  if (packed.length <= maxChars) return { packed, left: [] }
  // The longest start of the list that fits, by binary search.
  let fits = 0
  let fails = roots.length
  while (fails - fits > 1) {
    const mid = Math.floor((fits + fails) / 2)
    if (packRoots(roots.slice(0, mid)).length <= maxChars) fits = mid
    else fails = mid
  }
  return { packed: packRoots(roots.slice(0, fits)), left: roots.slice(fits) }
}

/**
 * The root list that `packRoots` packed. `maxBytes` caps the unzipped size:
 * a value over the cap throws, so a corrupt or very large value cannot use
 * all the memory.
 */
export function unpackRoots(packed: string, maxBytes?: number): PackedRoot[] {
  return JSON.parse(
    gunzipSync(
      Buffer.from(packed, "base64"),
      maxBytes ? { maxOutputLength: maxBytes } : {},
    ).toString("utf8"),
  )
}
