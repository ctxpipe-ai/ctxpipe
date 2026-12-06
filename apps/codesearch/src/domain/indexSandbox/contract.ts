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

import { SCIP_INDEXER_IDS } from "../indexing/detectLanguages.js"
import { SKIP_REASONS } from "../indexing/scipIndexers.js"
import {
  isZoektShardBasenameForName,
  zoektRepositoryIdentity,
} from "../zoekt/shardPrefix.js"

/** The largest run report that the broker reads. */
export const INDEX_RUN_REPORT_MAX_BYTES = 64 * 1024

/** The largest config object that the runner reads. */
export const INDEX_RUN_CONFIG_MAX_BYTES = 16 * 1024

/**
 * A presigned URL for one object of the run bucket: HTTPS on the regional
 * S3 host, virtual-hosted (`<bucket>.s3.<region>.amazonaws.com`) or path
 * style (`s3.<region>.amazonaws.com`). The S3 gateway endpoint of the task
 * subnet routes only the regional addresses (ADR-081, decision 2).
 */
const s3ObjectUrl = z
  .url({
    protocol: /^https$/,
    hostname:
      /^(?:[a-z0-9][a-z0-9.-]*\.)?s3\.[a-z]{2}(?:-[a-z]+)+-\d\.amazonaws\.com$/,
  })
  .refine((url) => {
    const parsed = new URL(url)
    return (
      parsed.username === "" && parsed.password === "" && parsed.port === ""
    )
  }, "A presigned URL has no user, password or port")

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

export const indexRunConfigSchema = z.strictObject({
  version: z.literal(1),
  runId,
  /** The end of the run, in UTC. */
  deadline: z.iso.datetime(),
  tarball: z.strictObject({ getUrl: s3ObjectUrl }),
  /** The first request of the runner: a PUT with `If-None-Match: *`. */
  startMarker: z.strictObject({ putUrl: s3ObjectUrl }),
  outputs: z.strictObject({
    shards: z.strictObject({ putUrl: s3ObjectUrl }),
    report: z.strictObject({ putUrl: s3ObjectUrl }),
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

export type IndexRunConfig = z.infer<typeof indexRunConfigSchema>

/** The steps of a run: each SCIP indexer, and `zoekt-index`. */
export const INDEX_RUN_STEPS = [...SCIP_INDEXER_IDS, "zoekt"] as const

export type IndexRunStep = (typeof INDEX_RUN_STEPS)[number]

const durationMs = z.number().int().nonnegative()

const reportEntry = z
  .strictObject({
    indexer: z.enum(INDEX_RUN_STEPS),
    outcome: z.enum(["indexed", "skipped", "failed"]),
    skipReason: z.enum(SKIP_REASONS).optional(),
    durationMs,
  })
  .refine(
    (entry) =>
      (entry.outcome === "skipped") === (entry.skipReason !== undefined),
    "A skip has a reason, and only a skip has one",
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
 * The entry names of the shard tarball: plain ustar, regular files only, no
 * directory entries and no links. `scip/<indexer>.scip` for each indexer
 * whose outcome is `indexed` (a skip gives no entry), and
 * `zoekt/<prefix>_v16.<5 digits>.zoekt` for each Zoekt shard, where the
 * prefix is the expected Name.
 */
export const shardTarballEntry = {
  scip: (indexer: (typeof SCIP_INDEXER_IDS)[number]) => `scip/${indexer}.scip`,
  zoekt: (basename: string) => `zoekt/${basename}`,
  /** The kind of an entry name, or null for each other name. */
  parse(
    name: string,
    expectedZoektName: string,
  ):
    | { kind: "scip"; indexer: (typeof SCIP_INDEXER_IDS)[number] }
    | { kind: "zoekt"; basename: string }
    | null {
    const scip = /^scip\/([a-z]+)\.scip$/.exec(name)?.[1]
    if (scip !== undefined)
      return scipIndexers.has(scip)
        ? {
            kind: "scip",
            indexer: scip as (typeof SCIP_INDEXER_IDS)[number],
          }
        : null
    const basename = /^zoekt\/([^/]+_v16\.\d{5}\.zoekt)$/.exec(name)?.[1]
    if (
      basename !== undefined &&
      isZoektShardBasenameForName(basename, expectedZoektName)
    )
      return { kind: "zoekt", basename }
    return null
  },
}
