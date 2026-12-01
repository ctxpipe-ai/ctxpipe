import { describe, expect, it } from "vitest"

import {
  type Diff,
  evaluate,
  parseDiff,
  type RepositoryResult,
  renderReport,
  type Run,
  share,
} from "./report.js"

// The head of a real `scip_diff --characters --fallback-locals --causes
// python` output: zulip, scip-python 0.6.8 against pyrefly 1.5.0.
const zulipDiff = `reference: 2017 documents, 601770 occurrences; candidate: 2017 documents, 574141 occurrences
same 508573 (84.51%), different 62206 (10.34%), missing 30991 (5.15%), extra 3362
project packages: reference scip-python python . ., candidate scip-python python zulip-server 0.1.0
  reference: same 414205, different 60454, missing 30990, extra 3058
  definition: same 94368, different 1752, missing 1, extra 304
fallback locals: reference 75991, candidate 34252
named (525779 reference occurrences): same 508330 (96.68%), different 15306 (2.91%), missing 2143 (0.41%), extra 50262
  named reference: same 413962, different 13554, missing 2142, extra 49958
  named definition: same 94368, different 1752, missing 1, extra 304
causes (outcome, document language, symbol shape): count
  different py   doubled name                 1743
  different py   nested function in descriptor 287
  different test nested function in descriptor 5036
  extra     py   fallback-local               1660

[different] zerver/models.py [10, 4, 9] role=0
  - local 3
  + scip-python python zulip-server 0.1.0 \`zerver.models\`/x.
`

const run = (overrides: Partial<Run> = {}): Run => ({
  exitCode: 0,
  wallSeconds: 1,
  peakRssKiB: 400 * 1024,
  indexBytes: 1000,
  ...overrides,
})

/** A diff with a named same share of `same` percent of 1,000 occurrences. */
const diffWith = (same: number, missing = 0): Diff => {
  const named = {
    same: same * 10,
    different: 1000 - same * 10 - missing * 10,
    missing: missing * 10,
    extra: 0,
  }
  return {
    ...parseDiff(zulipDiff),
    named,
    namedByRole: { definition: named, reference: named },
  }
}

const result = (
  overrides: Partial<RepositoryResult> = {},
): RepositoryResult => ({
  name: "zulip",
  source: "zulip/zulip",
  commit: "f6470bb378888dc5f274aafd426ee79880550dc5",
  oracle: run({ peakRssKiB: 3700 * 1024 }),
  candidate: { label: "pyrefly 1.6.0", run: run(), diff: diffWith(96) },
  ...overrides,
})

describe("parseDiff", () => {
  it("reads the counts, the named counts, the roles and the causes", () => {
    const diff = parseDiff(zulipDiff)
    expect(diff.referenceDocuments).toBe(2017)
    expect(diff.all).toEqual({
      same: 508573,
      different: 62206,
      missing: 30991,
      extra: 3362,
    })
    expect(diff.allByRole.definition.same).toBe(94368)
    expect(diff.fallbackLocals).toEqual({ reference: 75991, candidate: 34252 })
    expect(diff.projectPackages).toEqual({
      reference: "scip-python python . .",
      candidate: "scip-python python zulip-server 0.1.0",
    })
    expect(diff.named.same).toBe(508330)
    expect(diff.namedByRole.reference.missing).toBe(2142)
    expect(share(diff.named.same, diff.named).toFixed(2)).toBe("96.68")
    expect(diff.causes).toEqual([
      {
        outcome: "different",
        language: "py",
        cause: "doubled name",
        count: 1743,
      },
      {
        outcome: "different",
        language: "py",
        cause: "nested function in descriptor",
        count: 287,
      },
      {
        outcome: "different",
        language: "test",
        cause: "nested function in descriptor",
        count: 5036,
      },
      {
        outcome: "extra",
        language: "py",
        cause: "fallback-local",
        count: 1660,
      },
    ])
  })

  it("refuses an output without the fallback-local counts", () => {
    expect(() =>
      parseDiff(zulipDiff.replace(/^fallback locals:.*$/m, "")),
    ).toThrow(/--fallback-locals/)
  })
})

describe("evaluate", () => {
  it("passes the first switch at a named same share of 95% or more", () => {
    expect(evaluate([result()])).toEqual([])
  })

  it("fails the first switch below 95%", () => {
    const failures = evaluate([
      result({
        candidate: { label: "pyrefly 1.5.0", run: run(), diff: diffWith(94) },
      }),
    ])
    expect(failures).toEqual([
      "zulip: named same share 94.00% against scip-python is below 95%",
    ])
  })

  it("fails a run that does not exit 0 with a non-empty index", () => {
    const failures = evaluate([
      result({
        candidate: { label: "pyrefly 1.6.0", run: run({ indexBytes: 0 }) },
      }),
    ])
    expect(failures[0]).toMatch(/did not exit 0 with a non-empty index/)
  })

  it("fails when the oracle did not index the repository", () => {
    const failures = evaluate([result({ oracle: run({ exitCode: 134 }) })])
    expect(failures).toEqual([
      "zulip: scip-python did not index it (exit 134), so the shares are missing",
    ])
  })

  it("fails a bump that loses accuracy or memory against the pin", () => {
    const pinned = {
      label: "pyrefly 1.5.0",
      run: run(),
      diff: diffWith(97, 1),
    }
    const failures = evaluate([
      result({
        pinned,
        candidate: {
          label: "pyrefly 1.6.0",
          run: run({ peakRssKiB: 501 * 1024 }),
          diff: diffWith(96, 2),
        },
      }),
    ])
    expect(failures).toEqual([
      "zulip: named same share is 1.00 points below pyrefly 1.5.0",
      "zulip: named missing share is 1.00 points above pyrefly 1.5.0",
      "zulip: peak RSS 501 MiB is more than 25% above 400 MiB of pyrefly 1.5.0",
    ])
  })

  it("fails a run with no comparison with scip-python", () => {
    const failures = evaluate([
      result({ candidate: { label: "pyrefly 1.6.0", run: run() } }),
    ])
    expect(failures).toEqual([
      "zulip: pyrefly 1.6.0 has no comparison with scip-python",
    ])
  })

  it("fails a bump when the pinned version gives no baseline", () => {
    const failures = evaluate([
      result({
        pinned: { label: "pyrefly 1.5.0", run: run({ exitCode: 1 }) },
      }),
    ])
    expect(failures).toEqual([
      "zulip: pyrefly 1.5.0 did not give a baseline (exit 1, 1000 bytes), so the bar of a bump cannot apply",
    ])
  })

  it("passes a bump within 0.5 points and 25% of memory", () => {
    const pinned = { label: "pyrefly 1.5.0", run: run(), diff: diffWith(96) }
    const candidate = {
      label: "pyrefly 1.6.0",
      run: run({ peakRssKiB: 500 * 1024 }),
      diff: diffWith(96),
    }
    expect(evaluate([result({ pinned, candidate })])).toEqual([])
  })
})

describe("renderReport", () => {
  it("writes the result, the table rows and the classes", () => {
    const text = renderReport({
      date: "2026-12-01",
      candidateLabel: "pyrefly 1.5.0",
      argv: ["pyrefly", "check"],
      environment: "a Linux container",
      results: [
        result({
          candidate: {
            label: "pyrefly 1.5.0",
            run: run(),
            diff: parseDiff(zulipDiff),
          },
        }),
      ],
      failures: [],
    })
    expect(text).toContain("## Result: PASS")
    expect(text).toContain(
      "| zulip | pyrefly 1.5.0 | 0 | 2,017 | 1.0 | 400 | 84.51% | 96.68% | 2.91% | 0.41% | 50,262 | 98.18% | 96.35% |",
    )
    expect(text).toContain(
      "| different | nested function in descriptor | 2. nested function | 5,323 |",
    )
    expect(text).toContain("bar of the first switch")
    // The shares by role: all and named, in total and for each role.
    expect(text).toContain(
      "| zulip | pyrefly 1.5.0 | all | definitions | 98.18% | 1.82% | 0.00% | 304 |",
    )
    expect(text).toContain(
      "| zulip | pyrefly 1.5.0 | named | references | 96.35% | 3.15% | 0.50% | 49,958 |",
    )
  })

  it("marks a run of some repositories as partial, not as a pass", () => {
    const text = renderReport({
      date: "2026-12-01",
      candidateLabel: "pyrefly 1.5.0",
      argv: ["pyrefly", "check"],
      environment: "a Linux container",
      results: [result()],
      failures: [],
      partial: true,
    })
    expect(text).toContain("## Result: PARTIAL")
    expect(text).not.toContain("## Result: PASS")
  })

  it("shows the raw row of a src layout below the row of the bar", () => {
    const text = renderReport({
      date: "2026-12-01",
      candidateLabel: "pyrefly 1.5.0",
      argv: ["pyrefly", "check"],
      environment: "a Linux container",
      results: [
        result({
          candidate: {
            label: "pyrefly 1.5.0",
            run: run(),
            diff: diffWith(97),
            adjustments: ["class 7: the prefix `src.` is removed"],
            rawDiff: diffWith(42),
          },
        }),
      ],
      failures: [],
    })
    const rows = text
      .split("\n")
      // The rows of the accuracy table: the exit code follows the label.
      .filter((line) =>
        /^\| zulip \| pyrefly 1\.5\.0(, raw)? \| 0 \|/.test(line),
      )
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain("| 97.00% |")
    expect(text).toContain(
      "| zulip | class 7: the prefix `src.` is removed | 42.00% | 97.00% |",
    )
    expect(rows[1]).toMatch(
      /^\| zulip \| pyrefly 1\.5\.0, raw \|.*\| 42\.00% \|/,
    )
  })
})
