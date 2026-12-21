import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { isSeq } from "yaml"

import {
  type GitPack,
  type GitRemoteRead,
  listPackBlobs,
  readGitFiles,
  withGitDirectory,
} from "../../services/git/pack.js"
import {
  commitGitTree,
  type GitFileChange,
  stageGitFiles,
} from "../../services/git/write-tree.js"
import { updateKnowledgeMetadata } from "../workspaces/knowledge-metadata.js"
import { retractExtractionClaims } from "../workspaces/retract-extraction.js"
import { normalizeWorkspaceRepositoryUrl } from "../workspaces/slug.js"
import {
  checkAreaChange,
  parseAreaBody,
  withoutAreaSource,
} from "./area-file.js"
import { parseYamlObject, splitFrontMatter } from "./front-matter.js"
import {
  legacySourceUrl,
  ownershipMigrationFiles,
} from "./ownership-migration.js"
import {
  AREA_PATH,
  disallowedPathReason,
  fileOwnership,
  fileSources,
  normalizeSourceUrl,
  sourceIdentity,
  validatePatchStep,
} from "./patch-validator.js"

/** A file that the retraction leaves unchanged, and the reason. */
export type SkippedRetraction = { path: string; reason: string }

type UnlinkRetractionPlan = {
  files: GitFileChange[]
  deletePaths: string[]
  /** Files that the retraction cannot change. An operator changes them. */
  skipped: SkippedRetraction[]
}

/**
 * The host retraction of a source repository that a Workspace unlinks
 * (ADR-052 section 3, CTX-720). It reads the `knowledge/**.md` files at the
 * pack commit and returns one change set:
 *
 * - A file that the repository owns alone is deleted. The patch validator
 *   checks each delete as a step with a gone root (`rootGone`), so the
 *   delete cap does not apply.
 * - A shared area file loses the evidence lines and notes of the repository,
 *   and each rule that has no other evidence. The shared-file check of the
 *   validator (`checkAreaChange`) proves that the other sources keep theirs.
 *   Another shared file loses only the source path in `sources`. A shared
 *   area file that is not in the area format stays unchanged; the plan
 *   lists it in `skipped`.
 * - Each open claim whose `source` names the repository gets `valid_to`
 *   (the ADR-052 full retraction). A closed claim keeps its dates.
 * - An old pipeline file that the ownership migration did not move yet is
 *   retracted as the migration would give it: a `generated_by: ctxpipe` file
 *   whose absolute `source` URL is the repository (`legacySourceUrl`) is the
 *   repository's file. Else a later migration would give it to ingestion v2
 *   with only the unlinked repository in `sources`. Its delete goes through
 *   the same validator, on a local commit with the migrated text.
 *
 * - A file that the repository owns alone, but that lies outside the
 *   knowledge folders that the patch validator accepts (an old pipeline file
 *   in `knowledge/topics/`, for example), stays unchanged. The validator
 *   would refuse its delete on every attempt. The plan lists it in
 *   `skipped`, with the reason. An operator removes it by hand, or a
 *   re-ingestion upgrade removes it.
 *
 * Each edit gets the front matter check of a staged write: a YAML map. An
 * edit of a file that is not an area file keeps the body byte for byte.
 */
export async function planUnlinkRetraction(input: {
  pack: GitPack
  read: GitRemoteRead | null
  /** The repository that left the sources. */
  sourceUrl: string
  /**
   * The path of the source file that declared the repository and that the
   * merged revision removed (ADR-050 revision 2026-10-16). The files of the
   * repository list it in `sources`.
   */
  sourcePath: string
  workspaceRepositoryUrl: string
  observedAt: string
}): Promise<UnlinkRetractionPlan> {
  const source = normalizeSourceUrl(input.sourceUrl)
  const before = await readGitFiles(
    input.pack,
    (path) => path.startsWith("knowledge/") && path.endsWith(".md"),
    undefined,
    input.read,
  )
  const workspaceUrl = normalizeWorkspaceRepositoryUrl(
    input.workspaceRepositoryUrl,
  )
  const deletePaths: string[] = []
  // Old pipeline files: the patch validator reads ownership at its base
  // commit, so it checks these deletes on a commit with the migrated text.
  const legacyDeletes: Array<{ path: string; content: string }> = []
  const kept: Array<{ path: string; content: string }> = []
  const skipped: SkippedRetraction[] = []
  for (const file of before) {
    const legacy = legacySourceUrl(file.content, workspaceUrl)
    const migrated =
      legacy !== null && normalizeSourceUrl(legacy) === source
        ? ownershipMigrationFiles({
            workspaceRepositoryUrl: input.workspaceRepositoryUrl,
            sourcePaths: new Map([[legacy, input.sourcePath]]),
            files: [file],
          })[0]
        : undefined
    const content = migrated?.content ?? file.content
    const ownership = fileOwnership(content, input.sourcePath)
    const pathReason = disallowedPathReason(file.path)
    if (ownership === "sole" && pathReason !== null)
      skipped.push({ path: file.path, reason: pathReason })
    else if (ownership === "sole") {
      if (migrated) legacyDeletes.push(migrated)
      else deletePaths.push(file.path)
    } else if (ownership === "shared") {
      const shared = withoutSharedSource(file.path, content, input.sourcePath)
      if (typeof shared === "string")
        kept.push({ path: file.path, content: shared })
      else skipped.push({ path: file.path, reason: shared.skip })
    } else kept.push({ path: file.path, content })
  }
  const retracted = retractExtractionClaims({
    repositoryUrl: input.sourceUrl,
    observedAt: input.observedAt,
    workspaceRepositoryUrl: input.workspaceRepositoryUrl,
    files: kept,
  })
  const original = new Map(before.map((file) => [file.path, file.content]))
  const files = retracted
    .filter((file) => original.get(file.path) !== file.content)
    .map((file) => ({ path: file.path, content: file.content }))
  for (const file of files)
    checkRetractionEdit(file.path, original.get(file.path) ?? "", file.content)
  if (deletePaths.length)
    await validateDeletes(input.pack, input, deletePaths, input.read)
  const legacyDeletePaths = legacyDeletes.map((file) => file.path)
  if (legacyDeletes.length)
    await validateDeletes(
      // A local commit that only the validator reads; it is never pushed.
      await commitGitTree(
        await stageGitFiles(input.pack, legacyDeletes, [], input.read),
        {
          subject: "Migrate the old pipeline files that the retraction deletes",
          createdAt: input.observedAt,
        },
        input.read,
      ),
      input,
      legacyDeletePaths,
      input.read,
    )
  return {
    files,
    deletePaths: [...deletePaths, ...legacyDeletePaths].sort(),
    skipped: skipped.sort((a, b) => a.path.localeCompare(b.path)),
  }
}

/** The checks of a staged write that apply to a host edit (ADR-052 section 3). */
function checkRetractionEdit(path: string, before: string, after: string) {
  const front = splitFrontMatter(after)
  if (!front || !parseYamlObject(front.yaml))
    throw new Error(`The retraction of ${path} has no YAML front matter`)
  if (!AREA_PATH.test(path) && front.body !== splitFrontMatter(before)?.body)
    throw new Error(`The retraction of ${path} changes the body`)
}

/** `source` is the source path that left (ADR-050 revision 2026-10-16). */
function withoutSharedSource(
  path: string,
  content: string,
  sourcePath: string,
): string | { skip: string } {
  const source = sourceIdentity(sourcePath)
  const others = fileSources(content).filter((value) => value !== source)
  let next = content
  if (AREA_PATH.test(path)) {
    const front = splitFrontMatter(content)
    if (!front) throw new Error(`The area file ${path} has no front matter`)
    const beforeArea = parseAreaBody(front.body)
    if ("error" in beforeArea)
      return {
        skip: `The area file has a form that the host does not read: ${beforeArea.error}`,
      }
    const edited = withoutAreaSource(front.body, source)
    const afterArea = parseAreaBody(edited)
    if ("error" in afterArea)
      throw new Error(
        `The retraction of ${path} gives a form that the host cannot read`,
      )
    const change = checkAreaChange({
      before: beforeArea,
      after: afterArea,
      source,
      beforeSources: fileSources(content),
    })
    if ("error" in change)
      throw new Error(
        `The retraction of ${path} fails a check: ${change.error}`,
      )
    // `sources` loses the repository, so no evidence line or note of it
    // can stay.
    if (
      afterArea.rules.some((rule) => rule.sources.has(source)) ||
      afterArea.notes.some((note) => note.source === source)
    )
      throw new Error(
        `The retraction of ${path} leaves evidence of the repository`,
      )
    next = `${content.slice(0, content.length - front.body.length)}${edited}`
  }
  return updateKnowledgeMetadata(next, (document) => {
    const listed = document.get("sources", true)
    if (!isSeq(listed)) return
    listed.items = listed.items.filter((item) => {
      const value = (item as { value?: unknown }).value
      return typeof value !== "string" || others.includes(sourceIdentity(value))
    })
  })
}

/** Each delete goes through the patch validator, as a step with a gone root. */
async function validateDeletes(
  pack: GitPack,
  source: { sourceUrl: string; sourcePath: string },
  paths: readonly string[],
  read: GitRemoteRead | null,
): Promise<void> {
  await withGitDirectory(
    pack.sha,
    async (repoDir) => {
      const blobs = new Map(
        // Root-relative paths, as `readGitFiles` gives them.
        (await listPackBlobs(repoDir, pack)).map((b) => [b.path, b.sha]),
      )
      // A `patch.json` takes at most 10,000 ops and 1 MiB, so the deletes go
      // in batches on the same base. A delete does not depend on another one.
      const batchSize = 500
      for (let at = 0; at < paths.length; at += batchSize) {
        const batch = paths.slice(at, at + batchSize)
        const stagedDir = await mkdtemp(join(tmpdir(), "ctxpipe-unlink-"))
        try {
          await mkdir(join(stagedDir, "files"), { recursive: true })
          await writeFile(
            join(stagedDir, "patch.json"),
            JSON.stringify({
              ops: batch.map((path) => ({
                op: "delete",
                path,
                baseBlob: blobs.get(path),
              })),
            }),
          )
          const result = await validatePatchStep({
            repoDir,
            baseCommit: pack.sha,
            stagedDir,
            // A delete stamps no source revision; the Workspace commit
            // stands in.
            source: { url: source.sourceUrl, sha: pack.sha },
            sourcePath: source.sourcePath,
            skill: "unlink-retraction",
            bundle: "host",
            sourcePathExists: async () => false,
            readSourceFile: async () => null,
            rootGone: true,
            rootPath: pack.root ?? "",
          })
          if (
            result.rejections.length ||
            result.accepted.length !== batch.length
          )
            throw new Error(
              `The unlink retraction fails the patch validator: ${result.rejections
                .slice(0, 5)
                .map((r) => `${r.path}: ${r.rule}`)
                .join("; ")}`,
            )
        } finally {
          await rm(stagedDir, { recursive: true, force: true })
        }
      }
    },
    pack,
    read,
  )
}
