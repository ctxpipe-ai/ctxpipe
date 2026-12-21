import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { zoektRepositoryName } from "../zoekt/shardPrefix.js"
import {
  INDEX_RUN_REPORT_MAX_SKIPS,
  indexRunConfigSchema,
  indexRunConfigSchemaWith,
  indexRunReportSchema,
  shardTarballEntry,
  skipsWithin,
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
      zoekt: { putUrl: `${s3}/run/zoekt.tar?X-Amz-Signature=e` },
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
        skips: { sandbox_unsupported: 1 },
        durationMs: 2,
      },
      {
        indexer: "java",
        outcome: "indexed",
        issue: {
          kind: "incomplete",
          missing: 2,
          total: 5,
          timedOut: 0,
          gaps: ["no_semanticdb", "build_offline"],
        },
        skips: { no_semanticdb: 1, build_failed: 1, no_build_root: 3 },
        durationMs: 61_000,
      },
      {
        indexer: "clang",
        outcome: "skipped",
        skipReason: "no_compilation_database",
        issue: { kind: "missing", gap: "no_compilation_database" },
        skips: { no_compilation_database: 1 },
        durationMs: 3,
      },
      {
        indexer: "php",
        outcome: "failed",
        failure: { class: "exit", exitCode: 255 },
        durationMs: 5,
      },
      {
        indexer: "rust",
        outcome: "failed",
        failure: { class: "memory" },
        durationMs: 5,
      },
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
      "more than one day",
      { indexer: "go", outcome: "indexed", durationMs: 86_400_001 },
    ],
    [
      "free text",
      { indexer: "go", outcome: "failed", durationMs: 1, error: "stderr" },
    ],
    [
      "an unknown skip reason in the counts",
      { indexer: "go", outcome: "indexed", skips: { nope: 1 }, durationMs: 1 },
    ],
    [
      "a count of 0",
      {
        indexer: "go",
        outcome: "indexed",
        skips: { timeout: 0 },
        durationMs: 1,
      },
    ],
    [
      "a count above 1000",
      {
        indexer: "go",
        outcome: "indexed",
        skips: { timeout: 1001 },
        durationMs: 1,
      },
    ],
    [
      "counts on the Zoekt entry",
      {
        indexer: "zoekt",
        outcome: "skipped",
        skipReason: "timeout",
        skips: { timeout: 1 },
        durationMs: 1,
      },
    ],
    [
      "an issue as free text",
      {
        indexer: "go",
        outcome: "indexed",
        issue: "Go is missing",
        durationMs: 1,
      },
    ],
    [
      "an issue with an unknown gap",
      {
        indexer: "php",
        outcome: "skipped",
        skipReason: "no_vendor_directory",
        skips: { no_vendor_directory: 1 },
        issue: { kind: "missing", gap: "nope" },
        durationMs: 1,
      },
    ],
    [
      "an issue with an extra key",
      {
        indexer: "go",
        outcome: "indexed",
        issue: {
          kind: "incomplete",
          missing: 1,
          total: 2,
          timedOut: 0,
          gaps: [],
          roots: ["a"],
        },
        durationMs: 1,
      },
    ],
    [
      "an issue with more missing than total",
      {
        indexer: "go",
        outcome: "indexed",
        issue: {
          kind: "incomplete",
          missing: 3,
          total: 2,
          timedOut: 0,
          gaps: [],
        },
        durationMs: 1,
      },
    ],
    [
      "an issue with more timed out than missing",
      {
        indexer: "typescript",
        outcome: "indexed",
        issue: {
          kind: "incomplete",
          missing: 1,
          total: 2,
          timedOut: 2,
          gaps: [],
        },
        durationMs: 1,
      },
    ],
    [
      "an issue with a gap twice",
      {
        indexer: "go",
        outcome: "indexed",
        issue: {
          kind: "incomplete",
          missing: 2,
          total: 2,
          timedOut: 0,
          gaps: ["build_failed", "build_failed"],
        },
        durationMs: 1,
      },
    ],
    [
      "an issue on a failed entry",
      {
        indexer: "go",
        outcome: "failed",
        failure: { class: "other" },
        issue: { kind: "missing", gap: "timeout" },
        durationMs: 1,
      },
    ],
    [
      "a failed SCIP step with no failure class",
      { indexer: "go", outcome: "failed", durationMs: 1 },
    ],
    [
      "a failure class on a step that did not fail",
      {
        indexer: "go",
        outcome: "indexed",
        failure: { class: "other" },
        durationMs: 1,
      },
    ],
    [
      "a failure as free text",
      { indexer: "go", outcome: "failed", failure: "exit 1", durationMs: 1 },
    ],
    [
      "an unknown failure class",
      {
        indexer: "go",
        outcome: "failed",
        failure: { class: "segfault" },
        durationMs: 1,
      },
    ],
    [
      "an exit code above 255",
      {
        indexer: "go",
        outcome: "failed",
        failure: { class: "exit", exitCode: 256 },
        durationMs: 1,
      },
    ],
    [
      "an exit code on another class",
      {
        indexer: "go",
        outcome: "failed",
        failure: { class: "memory", exitCode: 1 },
        durationMs: 1,
      },
    ],
    [
      "a failure with a text key",
      {
        indexer: "go",
        outcome: "failed",
        failure: { class: "other", message: "stderr" },
        durationMs: 1,
      },
    ],
  ])("refuses an entry with %s", (_label, entry) => {
    expect(
      indexRunReportSchema.safeParse(report({ indexers: [entry] })).success,
    ).toBe(false)
  })

  it("accepts the skip reason indexer_crashed with its gap", () => {
    const entry = {
      indexer: "ruby",
      outcome: "skipped",
      skipReason: "indexer_crashed",
      skips: { indexer_crashed: 1 },
      issue: { kind: "missing", gap: "indexer_crashed" },
      durationMs: 8_000,
    }
    expect(
      indexRunReportSchema.safeParse(report({ indexers: [entry] })).success,
    ).toBe(true)
  })

  // Only the broker knows that no instance could launch: a run that claims
  // it gives no skip and no issue.
  it.each([
    ["the skip reason", { skipReason: "no_capacity" }],
    ["the skip count", { skips: { no_capacity: 1 } }],
    ["the gap", { issue: { kind: "missing", gap: "no_capacity" } }],
    [
      "a gap of an incomplete index",
      {
        issue: {
          kind: "incomplete",
          missing: 1,
          total: 2,
          timedOut: 0,
          gaps: ["no_capacity"],
        },
      },
    ],
  ])("refuses no_capacity as %s", (_label, fields) => {
    const entry = {
      indexer: "go",
      outcome: "skipped",
      skipReason: "build_failed",
      durationMs: 1_000,
      ...fields,
    }
    expect(
      indexRunReportSchema.safeParse(report({ indexers: [entry] })).success,
    ).toBe(false)
  })

  it("accepts the skip reason timeout", () => {
    const entry = {
      indexer: "typescript",
      outcome: "skipped",
      skipReason: "timeout",
      skips: { timeout: 4 },
      issue: {
        kind: "incomplete",
        missing: 4,
        total: 4,
        timedOut: 4,
        gaps: [],
      },
      durationMs: 152_000,
    }
    expect(
      indexRunReportSchema.safeParse(report({ indexers: [entry] })).success,
    ).toBe(true)
  })

  it("accepts a Zoekt step past its time with no skip count", () => {
    const entry = {
      indexer: "zoekt",
      outcome: "skipped",
      skipReason: "timeout",
      durationMs: 1,
    }
    expect(
      indexRunReportSchema.safeParse(report({ indexers: [entry] })).success,
    ).toBe(true)
  })

  // A report holds each step once, and the broker logs one event for each
  // counted skip: a report of repository code cannot make it log more than
  // INDEX_RUN_REPORT_MAX_SKIPS events.
  it("refuses a report with the same step twice", () => {
    const entry = { indexer: "go", outcome: "indexed", durationMs: 1 }
    expect(
      indexRunReportSchema.safeParse(report({ indexers: [entry, entry] }))
        .success,
    ).toBe(false)
  })

  it("refuses a report that counts more skips than the budget, over all its steps", () => {
    const entry = (indexer: string, times: number) => ({
      indexer,
      outcome: "indexed",
      skips: { build_failed: times },
      durationMs: 1,
    })
    const half = INDEX_RUN_REPORT_MAX_SKIPS / 2
    expect(
      indexRunReportSchema.safeParse(
        report({ indexers: [entry("go", half), entry("java", half)] }),
      ).success,
    ).toBe(true)
    expect(
      indexRunReportSchema.safeParse(
        report({ indexers: [entry("go", half), entry("java", half + 1)] }),
      ).success,
    ).toBe(false)
  })

  it("keeps the skips of a step that fit in the budget, and counts the cut", () => {
    expect(skipsWithin({ timeout: 3, build_failed: 2 }, 10)).toEqual({
      skips: { timeout: 3, build_failed: 2 },
      kept: 5,
      cut: 0,
    })
    expect(skipsWithin({ timeout: 3, build_failed: 2 }, 4)).toEqual({
      skips: { build_failed: 2, timeout: 2 },
      kept: 4,
      cut: 1,
    })
    expect(skipsWithin({ timeout: 3 }, 0)).toEqual({ kept: 0, cut: 3 })
    expect(skipsWithin({}, 5)).toEqual({ kept: 0, cut: 0 })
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

describe("the loopback option for tests", () => {
  const local = "http://127.0.0.1:7070/index-runs/run/checkout.tar"

  it("accepts plain HTTP on a loopback address only with the option", () => {
    const value = config({ tarball: { getUrl: local } })
    expect(indexRunConfigSchema.safeParse(value).success).toBe(false)
    expect(
      indexRunConfigSchemaWith({ loopbackHttpForTests: true }).safeParse(value)
        .success,
    ).toBe(true)
  })

  it("still refuses another plain HTTP host with the option", () => {
    const value = config({
      tarball: { getUrl: "http://169.254.169.254/latest/meta-data/" },
    })
    expect(
      indexRunConfigSchemaWith({ loopbackHttpForTests: true }).safeParse(value)
        .success,
    ).toBe(false)
  })

  it("is passed by no production file", async () => {
    const src = join(import.meta.dirname, "..", "..")
    const found: string[] = []
    for (const file of await readdir(src, { recursive: true })) {
      if (!/\.ts$/.test(file) || /\.test\.ts$/.test(file)) continue
      if (file.startsWith(`test${"/"}`)) continue
      if (file === join("domain", "indexSandbox", "contract.ts")) continue
      const text = await readFile(join(src, file), "utf8")
      if (text.includes("loopbackHttpForTests")) found.push(file)
    }
    expect(found).toEqual([])
  })
})

describe("the names in the shard tarball", () => {
  it("names a SCIP shard by its indexer and a Zoekt shard by its number", () => {
    expect(shardTarballEntry.scip("go")).toBe("scip/go.scip")
    expect(shardTarballEntry.zoekt(0)).toBe("zoekt/0.zoekt")
  })

  it("reads each name that the runner writes", () => {
    expect(shardTarballEntry.parse("scip/typescript.scip")).toEqual({
      kind: "scip",
      indexer: "typescript",
    })
    expect(shardTarballEntry.parse("zoekt/0.zoekt")).toEqual({
      kind: "zoekt",
      n: 0,
    })
    expect(shardTarballEntry.parse("zoekt/999.zoekt")).toEqual({
      kind: "zoekt",
      n: 999,
    })
  })

  it.each([
    "scip/zoekt.scip",
    "scip/cobol.scip",
    "scip/go.scip/",
    "./scip/go.scip",
    "scip/../go.scip",
    "go.scip",
    "zoekt/1000.zoekt",
    "zoekt/01.zoekt",
    "zoekt/-1.zoekt",
    "zoekt/1.zoekt.meta",
    "zoekt/x/1.zoekt",
    `zoekt/${encodeURIComponent(zoektName)}_v16.00000.zoekt`,
  ])("refuses the name %s", (name) => {
    expect(shardTarballEntry.parse(name)).toBeNull()
  })
})
