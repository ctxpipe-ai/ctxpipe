/**
 * The contract between the broker and the runner of an index run (ADR-081,
 * decision 2). They meet only at two JSON documents and one tarball:
 *
 * - The config object: the broker writes it, and the runner reads it from
 *   the presigned GET URL in its env `INDEX_RUN_CONFIG_URL`.
 * - The run report: the runner writes it, and the broker reads it with a
 *   size limit. The broker logs no free text of it, and it decides the
 *   result of a run from its own checks of the shards.
 * - The shard tarball: the runner writes it. Its entry names are below.
 *
 * Each schema is strict: an extra key fails the parse.
 */
import { z } from "zod"

import {
  SCIP_INDEXER_IDS,
  type ScipIndexerId,
} from "../indexing/detectLanguages.js"
import {
  SCIP_GAPS,
  type ScipIssue,
  SKIP_REASONS,
} from "../indexing/scipIndexers.js"
import { zoektRepositoryIdentity } from "../zoekt/shardPrefix.js"

/**
 * The name of the one container of the index task definition. The broker
 * and the factory task definition use it.
 *
 * @public
 */
export const INDEX_SANDBOX_CONTAINER_NAME = "runner"

/**
 * The env var of the presigned GET URL of the config object: the only
 * container override of a run.
 */
export const INDEX_RUN_CONFIG_URL_ENV = "INDEX_RUN_CONFIG_URL"

/**
 * The exit codes of the runner. The broker reads the outputs only after
 * `ok`. `startMarkerTaken`: the start marker was already there (HTTP 412),
 * so another party read the config first, and no indexer ran.
 */
export const INDEX_SANDBOX_EXIT_CODE = { ok: 0, startMarkerTaken: 3 } as const

/** The largest run report that the broker reads. */
export const INDEX_RUN_REPORT_MAX_BYTES = 64 * 1024

/** The largest config object that the runner reads. */
export const INDEX_RUN_CONFIG_MAX_BYTES = 16 * 1024

/**
 * A presigned URL for one object of the run bucket: HTTPS on the regional
 * S3 host, virtual-hosted (`<bucket>.s3.<region>.amazonaws.com`) or path
 * style (`s3.<region>.amazonaws.com`). The S3 gateway endpoint of the task
 * subnet routes only the regional addresses (ADR-081, decision 2).
 *
 * `loopbackHttpForTests` also accepts plain HTTP on a loopback address (an
 * S3-compatible server of a test). No production file passes it
 * (`contract.test.ts`).
 */
function s3ObjectUrl(options: { loopbackHttpForTests?: boolean }) {
  const regionalS3 =
    /^(?:[a-z0-9][a-z0-9.-]*\.)?s3\.[a-z]{2}(?:-[a-z]+)+-\d\.amazonaws\.com$/
  return z.url().refine((url) => {
    const parsed = new URL(url)
    if (parsed.username !== "" || parsed.password !== "") return false
    if (
      options.loopbackHttpForTests &&
      parsed.protocol === "http:" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(parsed.hostname)
    )
      return true
    return (
      parsed.protocol === "https:" &&
      parsed.port === "" &&
      regionalS3.test(parsed.hostname)
    )
  }, "Not a presigned URL on the regional S3 host")
}

/** A random run id: 32 lowercase hex characters. */
const runId = z.string().regex(/^[0-9a-f]{32}$/)

/**
 * The Zoekt repository Name of the run's own repository
 * (`zoektRepositoryName`). The names of ids and checkout keys use only these
 * characters.
 */
const zoektName = z
  .string()
  .max(512)
  .regex(/^[A-Za-z0-9_:.-]+$/)
  .refine(
    (name) => zoektRepositoryIdentity(name) !== null,
    "Not a Zoekt repository Name",
  )

/** The schema of the config object. Production uses `indexRunConfigSchema`. */
export function indexRunConfigSchemaWith(options: {
  loopbackHttpForTests?: boolean
}) {
  const url = s3ObjectUrl(options)
  return z.strictObject({
    version: z.literal(1),
    runId,
    /** The end of the run, in UTC. */
    deadline: z.iso.datetime(),
    tarball: z.strictObject({ getUrl: url }),
    /**
     * The first request of the runner: a PUT with `If-None-Match: *`, which
     * the broker signs into the URL.
     */
    startMarker: z.strictObject({ putUrl: url }),
    outputs: z.strictObject({
      shards: z.strictObject({ putUrl: url }),
      report: z.strictObject({ putUrl: url }),
    }),
    /**
     * The identity of the run's own repository in the metadata of its Zoekt
     * shards. The broker checks each shard against the values that it
     * expects itself, never against a value from the run.
     */
    zoekt: z.strictObject({
      repoId: z
        .number()
        .int()
        .positive()
        .max(2 ** 32 - 1),
      name: zoektName,
    }),
  })
}

export const indexRunConfigSchema = indexRunConfigSchemaWith({})

export type IndexRunConfig = z.infer<typeof indexRunConfigSchema>

/** The steps of a run: each SCIP indexer, and `zoekt-index`. */
const INDEX_RUN_STEPS = [...SCIP_INDEXER_IDS, "zoekt"] as const

/** A time in ms, at most one day. */
const durationMs = z.number().int().min(0).max(86_400_000)

/** A count of roots or projects. */
const count = z.number().int().min(0).max(100_000)

/**
 * The issue of a SCIP step as codes and counts (`ScipIssue`), never as text
 * and never with a root name. The broker gives the text of the repository
 * status from it (`scipIssueText`).
 */
const issue = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("missing"), gap: z.enum(SCIP_GAPS) }),
    z.strictObject({
      kind: z.literal("incomplete"),
      missing: count.min(1),
      total: count.min(1),
      timedOut: count,
      gaps: z.array(z.enum(SCIP_GAPS)).max(SCIP_GAPS.length),
    }),
  ])
  .refine(
    (value) =>
      value.kind === "missing" ||
      (value.missing <= value.total &&
        value.timedOut <= value.missing &&
        new Set(value.gaps).size === value.gaps.length),
    "An issue has at most `total` missing, at most `missing` timed out, and each gap once",
  ) satisfies z.ZodType<ScipIssue>

const reportEntry = z
  .strictObject({
    indexer: z.enum(INDEX_RUN_STEPS),
    outcome: z.enum(["indexed", "skipped", "failed"]),
    skipReason: z.enum(SKIP_REASONS).optional(),
    issue: issue.optional(),
    /**
     * How many times the step logged each skip reason (one skip of the
     * checkout, or one for each root). The broker logs as many skips, so the
     * counts of the SCIP dashboard are those of the in-container path.
     */
    skips: z
      .partialRecord(z.enum(SKIP_REASONS), z.number().int().min(1).max(1000))
      .optional(),
    durationMs,
  })
  .refine(
    (entry) =>
      (entry.outcome === "skipped") === (entry.skipReason !== undefined),
    "A skip has a reason, and only a skip has one",
  )
  .refine(
    (entry) =>
      entry.indexer === "zoekt" ||
      entry.skipReason === undefined ||
      (entry.skips?.[entry.skipReason] ?? 0) >= 1,
    "A SCIP skip counts its own reason",
  )
  .refine(
    (entry) =>
      entry.indexer !== "zoekt" ||
      (entry.issue === undefined && entry.skips === undefined),
    "The Zoekt step has no issue and no skip count",
  )
  .refine(
    (entry) => entry.outcome !== "failed" || entry.issue === undefined,
    "A failed step has no issue: its phase fails",
  )

export const indexRunReportSchema = z.strictObject({
  version: z.literal(1),
  runId,
  indexers: z.array(reportEntry).max(32),
  totalMs: durationMs,
})

export type IndexRunReport = z.infer<typeof indexRunReportSchema>

const scipIndexers: ReadonlySet<string> = new Set(SCIP_INDEXER_IDS)

/**
 * The member names of the shard tarball: plain ustar, regular files only, no
 * directory entries, no links and no duplicate name. `scip/<indexer>.scip`
 * for each indexer whose outcome is `indexed` (a skip gives no member), and
 * `zoekt/<n>.zoekt` for each Zoekt shard, with `n` from 0 to 999 and no
 * leading zero. A real Zoekt shard name is longer than the 100 bytes of a
 * ustar name, so the broker renames each shard after its checks.
 */
export const shardTarballEntry = {
  scip: (indexer: ScipIndexerId) => `scip/${indexer}.scip`,
  zoekt: (n: number) => `zoekt/${n}.zoekt`,
  /** The kind of a member name, or null for each other name. */
  parse(
    name: string,
  ):
    | { kind: "scip"; indexer: ScipIndexerId }
    | { kind: "zoekt"; n: number }
    | null {
    const scip = /^scip\/([a-z]+)\.scip$/.exec(name)?.[1]
    if (scip !== undefined)
      return scipIndexers.has(scip)
        ? {
            kind: "scip",
            indexer: scip as ScipIndexerId,
          }
        : null
    const n = /^zoekt\/(0|[1-9]\d{0,2})\.zoekt$/.exec(name)?.[1]
    return n === undefined ? null : { kind: "zoekt", n: Number(n) }
  },
}
