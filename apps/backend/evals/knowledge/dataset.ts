import { readFile } from "node:fs/promises"

import { z } from "zod"

import { workspaceRootPathSchema } from "../../src/domain/workspaces/root-path.js"

/*
 * The question set of the knowledge-plane evals (ADR-069 decision 5),
 * version 0. A dataset is one JSON file: the corpora, and the questions with
 * their gold labels. The gold labels are paths of documents in the frozen
 * context repo of the corpus.
 */

/** The categories of ADR-069 decision 5. */
export const CATEGORIES = [
  "lookup",
  "multi-hop",
  "cross-source",
  "time",
  "disagreement",
  "image",
  "no-answer",
] as const

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)

/** A path in the context repo, as `follow_links` accepts it (`checkPath`). */
const path = z
  .string()
  .min(1)
  .max(1_024)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\0") &&
      value.split("/").every((segment) => segment !== "" && segment !== ".."),
    { message: "A path is relative, with no empty or `..` segment." },
  )

const corpusSchema = z.strictObject({
  id,
  /** The public source, for example `kubernetes/enhancements`. */
  source: z.string().min(1),
  /** The frozen context repo: the ingest output of ADR-069 decision 3. */
  contextRepo: z.strictObject({
    url: z.url(),
    sha: z.string().regex(/^[0-9a-f]{40}$/),
    /**
     * The root folder of the Workspace in the context repo (`""` is the
     * repository root). The gold paths are relative to it, as the tools
     * give them.
     */
    root: workspaceRootPathSchema.default(""),
  }),
  /** The id of the Workspace fixture that holds the context repo. */
  workspace: id,
  /**
   * A context repo that this folder holds as files (CTX-1754): the path of
   * its commits manifest, from `evals/knowledge/`. The hydrate builds the
   * repo (`buildFixtureRepo` in `corpus.ts`) and reads it at
   * `contextRepo.url` through a URL rewrite to the built folder, so the URL
   * needs no server.
   */
  fixture: path.optional(),
})

/**
 * The status of an expected position: a label of the data, for the metric
 * of the disagreements shown. The product gives no status (ADR-068
 * decision 4).
 */
export const POSITION_STATUSES = [
  "current",
  "superseded",
  "disputed",
  "scoped",
] as const

const positionSchema = z.strictObject({
  refs: z.array(path).min(1),
  status: z.enum(POSITION_STATUSES),
})

/** A stored claim between two documents, as `follow_links` gives it. */
const expectedClaimSchema = z.strictObject({
  from: path,
  to: path,
  predicate: z.string().regex(/^[A-Z][A-Z_]*$/),
  validFrom: z.iso.datetime().nullable(),
  validTo: z.iso.datetime().nullable(),
})

export const questionSchema = z.strictObject({
  id,
  corpus: id,
  category: z.enum(CATEGORIES),
  /** `dev` to tune with; `holdout` for the keep-or-revert decision only. */
  split: z.enum(["dev", "holdout"]),
  text: z.string().trim().min(1).max(4_000),
  /** The relevant documents. Empty only for `no-answer`. */
  gold: z.array(path),
  /**
   * The start documents of `follow_links`. With seeds, the run also measures
   * the traversal recall and, with `positions`, the positions.
   */
  seeds: z.array(path).min(1).max(10).optional(),
  /** The expected positions of a `disagreement` question. */
  positions: z.array(positionSchema).optional(),
  /**
   * The stale distractors: archived, retired or superseded copies that also
   * answer the question. They are not gold. The regression check "live
   * first" needs a gold document before each of them in the search.
   */
  stale: z.array(path).min(1).optional(),
  /**
   * The `updatedAfter` filter of the search (CTX-1710): only documents whose
   * source changed after this time. A "what changed after T" question.
   */
  updatedAfter: z.iso.datetime({ offset: true }).optional(),
  /**
   * The stored claims that `follow_links` must show between gold documents,
   * with their time window (check 9). A null bound is an open window.
   */
  claims: z.array(expectedClaimSchema).min(1).optional(),
  /** The facts that a correct answer holds (the agent-task level). */
  keyFacts: z.array(z.string().min(1)),
})

export type Corpus = z.infer<typeof corpusSchema>
export type Question = z.infer<typeof questionSchema>
export type Position = z.infer<typeof positionSchema>

/**
 * `positions` with each document one time: a document stays only in its
 * first position, and a position with no document left goes out. The other
 * positions stay apart, also when their status is the same (two disputed
 * positions are a disagreement).
 */
export function onePositionEach(positions: readonly Position[]): Position[] {
  const placed = new Set<string>()
  return positions.flatMap((position) => {
    const refs = [...new Set(position.refs)].filter((ref) => !placed.has(ref))
    for (const ref of refs) placed.add(ref)
    return refs.length > 0 ? [{ ...position, refs }] : []
  })
}

/** The problems of one question that the field types do not catch. */
export function questionProblems(question: Question): string[] {
  const problems: string[] = []
  const noAnswer = question.category === "no-answer"
  if (noAnswer && question.gold.length > 0)
    problems.push("a no-answer question has no gold document")
  if (!noAnswer && question.gold.length === 0)
    problems.push("the question needs at least one gold document")
  if (!noAnswer && question.keyFacts.length === 0)
    problems.push("the question needs at least one key fact")
  if (question.category === "disagreement") {
    const positions = question.positions ?? []
    const refs = positions.flatMap((position) => position.refs)
    if (!question.seeds)
      problems.push("a disagreement question needs seeds for follow_links")
    if (positions.length < 2)
      problems.push("a disagreement question needs at least two positions")
    else {
      // The positions disagree: two or more documents, each in one
      // position, and not all of them current.
      if (new Set(refs).size !== refs.length)
        problems.push("a document is in more than one position")
      if (new Set(refs).size < 2)
        problems.push(
          "a disagreement question needs at least two documents in its positions",
        )
      if (positions.every((position) => position.status === "current"))
        problems.push(
          "a disagreement question needs a position that is not current",
        )
    }
  }
  const gold = new Set(question.gold)
  if (noAnswer && question.stale)
    problems.push("a no-answer question has no stale distractor")
  for (const ref of question.stale ?? [])
    if (gold.has(ref)) problems.push(`stale ref ${ref} is gold`)
  for (const position of question.positions ?? [])
    for (const ref of position.refs)
      if (!gold.has(ref)) problems.push(`position ref ${ref} is not gold`)
  if (question.claims && !question.seeds)
    problems.push(
      "a question with expected claims needs seeds for follow_links",
    )
  for (const claim of question.claims ?? [])
    for (const ref of [claim.from, claim.to])
      if (!gold.has(ref)) problems.push(`claim ref ${ref} is not gold`)
  return problems
}

export const datasetSchema = z
  .strictObject({
    version: z.string().min(1),
    corpora: z.array(corpusSchema).min(1),
    questions: z.array(questionSchema).min(1),
  })
  .superRefine((dataset, context) => {
    const corpora = new Set<string>()
    for (const corpus of dataset.corpora) {
      if (corpora.has(corpus.id))
        context.addIssue({
          code: "custom",
          message: `Corpus ${corpus.id} is in the dataset twice.`,
        })
      corpora.add(corpus.id)
    }
    const questions = new Set<string>()
    for (const question of dataset.questions) {
      if (questions.has(question.id))
        context.addIssue({
          code: "custom",
          message: `Question ${question.id} is in the dataset twice.`,
        })
      questions.add(question.id)
      if (!corpora.has(question.corpus))
        context.addIssue({
          code: "custom",
          message: `Question ${question.id} names the unknown corpus ${question.corpus}.`,
        })
      for (const problem of questionProblems(question))
        context.addIssue({
          code: "custom",
          message: `Question ${question.id}: ${problem}.`,
        })
    }
  })

export type Dataset = z.infer<typeof datasetSchema>

/** A frozen dataset before its questions: the input of `draft`. */
export const frozenCorporaSchema = z.object({
  version: z.string().min(1),
  corpora: z.array(corpusSchema).min(1),
})

/** Read and check a dataset file. */
export async function readDataset(file: string): Promise<Dataset> {
  return datasetSchema.parse(JSON.parse(await readFile(file, "utf8")))
}
