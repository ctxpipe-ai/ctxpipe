import { describe, expect, it } from "vitest"

import { zoektRepositoryName } from "../zoekt/shardPrefix.js"
import {
  indexRunConfigSchema,
  indexRunReportSchema,
  shardTarballEntry,
} from "./contract.js"

const s3 = "https://index-runs.s3.us-west-2.amazonaws.com"
const zoektName = zoektRepositoryName({ orgId: "org_a", repoId: "repo_b" })

function config(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    runId: "0123456789abcdef0123456789abcdef",
    deadline: "2026-12-06T05:10:00.000Z",
    tarball: { getUrl: `${s3}/run/checkout.tar?X-Amz-Signature=a` },
    startMarker: { putUrl: `${s3}/run/started?X-Amz-Signature=b` },
    outputs: {
      shards: { putUrl: `${s3}/run/shards.tar?X-Amz-Signature=c` },
      report: { putUrl: `${s3}/run/report.json?X-Amz-Signature=d` },
    },
    zoekt: { repoId: 42, name: zoektName },
    ...overrides,
  }
}

function report(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    runId: "0123456789abcdef0123456789abcdef",
    indexers: [
      { indexer: "go", outcome: "indexed", durationMs: 3350 },
      {
        indexer: "dotnet",
        outcome: "skipped",
        skipReason: "sandbox_unsupported",
        durationMs: 2,
      },
      { indexer: "php", outcome: "failed", durationMs: 5 },
      { indexer: "zoekt", outcome: "indexed", durationMs: 900 },
    ],
    totalMs: 40079,
    ...overrides,
  }
}

describe("the config object of an index run", () => {
  it("accepts the shape that the broker writes", () => {
    expect(indexRunConfigSchema.parse(config())).toEqual(config())
  })

  it("accepts a path-style URL on the regional S3 host", () => {
    const getUrl = "https://s3.eu-central-1.amazonaws.com/index-runs/run/a.tar"
    expect(
      indexRunConfigSchema.safeParse(config({ tarball: { getUrl } })).success,
    ).toBe(true)
  })

  it.each([
    ["plain http", "http://index-runs.s3.us-west-2.amazonaws.com/run/a.tar"],
    ["the global S3 host", "https://index-runs.s3.amazonaws.com/run/a.tar"],
    ["the global path-style host", "https://s3.amazonaws.com/index-runs/a.tar"],
    ["another host", "https://collector.observability.internal/a.tar"],
    ["a look-alike host", "https://s3.us-west-2.amazonaws.com.evil.test/a"],
    ["credentials in the URL", "https://u:p@s3.us-west-2.amazonaws.com/b/a"],
    ["IMDS", "http://169.254.169.254/latest/meta-data/"],
  ])("refuses a URL with %s", (_label, getUrl) => {
    expect(
      indexRunConfigSchema.safeParse(config({ tarball: { getUrl } })).success,
    ).toBe(false)
  })

  it("refuses an extra key, also inside a nested object", () => {
    expect(
      indexRunConfigSchema.safeParse(config({ traceparent: "00-a-b-01" }))
        .success,
    ).toBe(false)
    expect(
      indexRunConfigSchema.safeParse(
        config({ zoekt: { repoId: 42, name: zoektName, url: "https://x" } }),
      ).success,
    ).toBe(false)
  })

  it.each([
    ["upper-case hex", "0123456789ABCDEF0123456789ABCDEF"],
    ["31 characters", "0123456789abcdef0123456789abcde"],
    ["a non-hex character", "0123456789abcdef0123456789abcdeg"],
  ])("refuses a run id with %s", (_label, runId) => {
    expect(indexRunConfigSchema.safeParse(config({ runId })).success).toBe(
      false,
    )
  })

  it("refuses a deadline that is not in UTC", () => {
    expect(
      indexRunConfigSchema.safeParse(
        config({ deadline: "2026-12-06T16:10:00+11:00" }),
      ).success,
    ).toBe(false)
  })

  it("refuses a Zoekt identity that is not a Zoekt repository Name", () => {
    for (const zoekt of [
      { repoId: 0, name: zoektName },
      { repoId: 1.5, name: zoektName },
      { repoId: 42, name: "owner/repo" },
      { repoId: 42, name: `${zoektName}/../x` },
    ])
      expect(indexRunConfigSchema.safeParse(config({ zoekt })).success).toBe(
        false,
      )
  })

  it("refuses a version other than 1", () => {
    expect(indexRunConfigSchema.safeParse(config({ version: 2 })).success).toBe(
      false,
    )
  })
})

describe("the run report", () => {
  it("accepts the shape that the runner writes", () => {
    expect(indexRunReportSchema.parse(report())).toEqual(report())
  })

  it.each([
    [
      "an unknown indexer",
      { indexer: "cobol", outcome: "indexed", durationMs: 1 },
    ],
    [
      "an unknown skip reason",
      { indexer: "go", outcome: "skipped", skipReason: "nope", durationMs: 1 },
    ],
    [
      "a skip with no reason",
      { indexer: "go", outcome: "skipped", durationMs: 1 },
    ],
    [
      "a reason on an indexed entry",
      {
        indexer: "go",
        outcome: "indexed",
        skipReason: "timeout",
        durationMs: 1,
      },
    ],
    ["a negative time", { indexer: "go", outcome: "indexed", durationMs: -1 }],
    [
      "a fraction of a ms",
      { indexer: "go", outcome: "indexed", durationMs: 1.5 },
    ],
    [
      "free text",
      { indexer: "go", outcome: "failed", durationMs: 1, error: "stderr" },
    ],
  ])("refuses an entry with %s", (_label, entry) => {
    expect(
      indexRunReportSchema.safeParse(report({ indexers: [entry] })).success,
    ).toBe(false)
  })

  it("accepts the skip reason timeout", () => {
    const entry = {
      indexer: "typescript",
      outcome: "skipped",
      skipReason: "timeout",
      durationMs: 152_000,
    }
    expect(
      indexRunReportSchema.safeParse(report({ indexers: [entry] })).success,
    ).toBe(true)
  })

  it("refuses more than 32 entries", () => {
    const entry = { indexer: "go", outcome: "indexed", durationMs: 1 }
    expect(
      indexRunReportSchema.safeParse(
        report({ indexers: Array.from({ length: 33 }, () => entry) }),
      ).success,
    ).toBe(false)
  })
})

describe("the names in the shard tarball", () => {
  it("names a SCIP shard by its indexer", () => {
    expect(shardTarballEntry.scip("go")).toBe("scip/go.scip")
  })

  it("reads each name that the runner writes", () => {
    expect(shardTarballEntry.parse("scip/typescript.scip", zoektName)).toEqual({
      kind: "scip",
      indexer: "typescript",
    })
    const shard = `${encodeURIComponent(zoektName)}_v16.00000.zoekt`
    expect(shardTarballEntry.parse(`zoekt/${shard}`, zoektName)).toEqual({
      kind: "zoekt",
      basename: shard,
    })
  })

  it.each([
    "scip/zoekt.scip",
    "scip/cobol.scip",
    "scip/go.scip/",
    "./scip/go.scip",
    "scip/../go.scip",
    "go.scip",
    `zoekt/${encodeURIComponent(zoektRepositoryName({ orgId: "org_a", repoId: "repo_c" }))}_v16.00000.zoekt`,
    `zoekt/${encodeURIComponent(zoektName)}_v16.00000.zoekt.meta`,
    `zoekt/${encodeURIComponent(zoektName)}_v16.0000.zoekt`,
    `zoekt/x/${encodeURIComponent(zoektName)}_v16.00000.zoekt`,
  ])("refuses the name %s", (name) => {
    expect(shardTarballEntry.parse(name, zoektName)).toBeNull()
  })
})
