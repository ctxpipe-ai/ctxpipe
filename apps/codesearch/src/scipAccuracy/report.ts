/**
 * The pure part of the pyrefly accuracy harness (ADR-078 decision 6): it
 * reads the output of `scip_diff`, applies the bar of a version bump and the
 * bar of the first switch, and writes the Markdown report. `harness.ts` runs
 * the indexers and gives the results to this module.
 */

export type Counts = {
  same: number
  different: number
  missing: number
  extra: number
}

/** The output of `scip_diff --fallback-locals --causes python`. */
export type Diff = {
  referenceDocuments: number
  candidateDocuments: number
  all: Counts
  allByRole: { definition: Counts; reference: Counts }
  fallbackLocals: { reference: number; candidate: number }
  named: Counts
  namedByRole: { definition: Counts; reference: Counts }
  causes: { outcome: string; language: string; cause: string; count: number }[]
  /** With `--ignore-project-package`: the project package of each side. */
  projectPackages?: { reference: string; candidate: string }
}

/** One indexer run in the runner container. */
export type Run = {
  exitCode: number
  wallSeconds: number
  peakRssKiB: number
  indexBytes: number
}

export type Version = {
  label: string
  run: Run
  /** The diff that the bar uses, after the adjustments. */
  diff?: Diff
  /** The adjustments of `diff`, each with its class and cause. */
  adjustments?: string[]
  /** With adjustments: the diff without them. */
  rawDiff?: Diff
}

export type RepositoryResult = {
  name: string
  source: string
  commit: string
  oracle: Run
  /** Absent in the first switch, or when the candidate is the pin. */
  pinned?: Version
  candidate: Version
  /** The candidate against the pinned version. */
  candidateVersusPinned?: Diff
}

function counts(line: string | undefined): Counts {
  const match =
    line &&
    /same (\d+)(?: \([\d.]+%\))?, different (\d+)(?: \([\d.]+%\))?, missing (\d+)(?: \([\d.]+%\))?, extra (\d+)/.exec(
      line,
    )
  if (!match) throw new Error(`scip_diff output: no counts in ${line}`)
  const [same, different, missing, extra] = match.slice(1).map(Number)
  return {
    same: same ?? 0,
    different: different ?? 0,
    missing: missing ?? 0,
    extra: extra ?? 0,
  }
}

/** Reads the summary lines of `scip_diff --fallback-locals --causes python`. */
export function parseDiff(text: string): Diff {
  const lines = text.split("\n")
  const find = (prefix: string) => lines.find((l) => l.startsWith(prefix))
  // A role line: scip_diff leaves it out when the role has no occurrence.
  const optional = (prefix: string) => {
    const line = find(prefix)
    return line ? counts(line) : { same: 0, different: 0, missing: 0, extra: 0 }
  }
  const header =
    /^reference: (\d+) documents, \d+ occurrences; candidate: (\d+) documents/.exec(
      lines[0] ?? "",
    )
  const fallback = /^fallback locals: reference (\d+), candidate (\d+)/.exec(
    find("fallback locals:") ?? "",
  )
  if (!header || !fallback)
    throw new Error(
      "scip_diff output: no header or no fallback locals; run it with --fallback-locals",
    )
  const packages = /^project packages: reference (.*), candidate (.*)$/.exec(
    find("project packages:") ?? "",
  )
  const causes: Diff["causes"] = []
  const start = lines.findIndex((l) => l.startsWith("causes "))
  for (const line of lines.slice(start + 1)) {
    // `  <outcome> <language> <cause, can have spaces> <count>`
    const match = /^ {2}(\S+) +(\S+) +(.+?) +(\d+)$/.exec(line)
    if (!match) break
    causes.push({
      outcome: match[1] ?? "",
      language: match[2] ?? "",
      cause: match[3] ?? "",
      count: Number(match[4]),
    })
  }
  return {
    referenceDocuments: Number(header[1]),
    candidateDocuments: Number(header[2]),
    all: counts(lines[1]),
    allByRole: {
      definition: optional("  definition:"),
      reference: optional("  reference:"),
    },
    fallbackLocals: {
      reference: Number(fallback[1]),
      candidate: Number(fallback[2]),
    },
    named: counts(find("named (")),
    namedByRole: {
      definition: optional("  named definition:"),
      reference: optional("  named reference:"),
    },
    causes,
    ...(packages && {
      projectPackages: {
        reference: packages[1] ?? "",
        candidate: packages[2] ?? "",
      },
    }),
  }
}

/** A share of the occurrences of the reference, in percent. */
export function share(part: number, of: Counts): number {
  const total = of.same + of.different + of.missing
  return total === 0 ? 0 : (100 * part) / total
}

/** A run that exited 0 and wrote a non-empty index. */
export const succeeded = (run: Run) => run.exitCode === 0 && run.indexBytes > 0

/**
 * The bar of ADR-078 decision 6. Without a pinned version (the first
 * switch, or a rerun of the pin), only the floor and the run rule apply.
 * The trap test of decision 3 is its own check (the pyrefly trap tests of
 * `scipIndexers.realIndexers.test.ts`).
 */
export function evaluate(results: RepositoryResult[]): string[] {
  const failures: string[] = []
  for (const { name, oracle, pinned, candidate } of results) {
    const fail = (reason: string) => failures.push(`${name}: ${reason}`)
    if (!succeeded(candidate.run)) {
      fail(
        `${candidate.label} did not exit 0 with a non-empty index (exit ${candidate.run.exitCode}, ${candidate.run.indexBytes} bytes)`,
      )
      continue
    }
    if (!succeeded(oracle)) {
      fail(
        `scip-python did not index it (exit ${oracle.exitCode}), so the shares are missing`,
      )
      continue
    }
    if (!candidate.diff) {
      fail(`${candidate.label} has no comparison with scip-python`)
      continue
    }
    const same = share(candidate.diff.named.same, candidate.diff.named)
    if (same < 95)
      fail(
        `named same share ${same.toFixed(2)}% against scip-python is below 95%`,
      )
    if (!pinned) continue
    // A bump compares with the pinned version: without its index or its
    // shares, the bar cannot apply, so the candidate fails.
    if (!succeeded(pinned.run) || !pinned.diff) {
      fail(
        `${pinned.label} did not give a baseline (exit ${pinned.run.exitCode}, ${pinned.run.indexBytes} bytes), so the bar of a bump cannot apply`,
      )
      continue
    }
    const sameDrop =
      share(pinned.diff.named.same, pinned.diff.named) -
      share(candidate.diff.named.same, candidate.diff.named)
    if (sameDrop > 0.5)
      fail(
        `named same share is ${sameDrop.toFixed(2)} points below ${pinned.label}`,
      )
    const missingRise =
      share(candidate.diff.named.missing, candidate.diff.named) -
      share(pinned.diff.named.missing, pinned.diff.named)
    if (missingRise > 0.5)
      fail(
        `named missing share is ${missingRise.toFixed(2)} points above ${pinned.label}`,
      )
    if (candidate.run.peakRssKiB > 1.25 * pinned.run.peakRssKiB)
      fail(
        `peak RSS ${mib(candidate.run.peakRssKiB)} MiB is more than 25% above ${mib(pinned.run.peakRssKiB)} MiB of ${pinned.label}`,
      )
  }
  return failures
}

const mib = (kib: number) => Math.round(kib / 1024).toLocaleString("en-US")
const percent = (value: number) => `${value.toFixed(2)}%`
const integer = (value: number) => value.toLocaleString("en-US")

type ReportInput = {
  date: string
  pinnedLabel?: string
  candidateLabel: string
  argv: string[]
  environment: string
  results: RepositoryResult[]
  failures: string[]
  /** A run of some repositories only: not a pass of the bar. */
  partial?: boolean
}

function runRow(name: string, label: string, run: Run, diff?: Diff): string {
  const named = diff?.named
  const cells = [
    name,
    label,
    String(run.exitCode),
    diff ? integer(diff.candidateDocuments) : "—",
    run.wallSeconds.toFixed(1),
    mib(run.peakRssKiB),
    diff ? percent(share(diff.all.same, diff.all)) : "—",
    named ? percent(share(named.same, named)) : "—",
    named ? percent(share(named.different, named)) : "—",
    named ? percent(share(named.missing, named)) : "—",
    named ? integer(named.extra) : "—",
    diff
      ? percent(
          share(diff.namedByRole.definition.same, diff.namedByRole.definition),
        )
      : "—",
    diff
      ? percent(
          share(diff.namedByRole.reference.same, diff.namedByRole.reference),
        )
      : "—",
  ]
  return `| ${cells.join(" | ")} |`
}

/** The Markdown report of one harness run. */
export function renderReport(input: ReportInput): string {
  const { results } = input
  const out: string[] = []
  const firstSwitch = !input.pinnedLabel
  out.push(
    `# pyrefly accuracy report: ${input.candidateLabel}`,
    "",
    "`apps/codesearch/src/scipAccuracy/harness.ts` writes this file (ADR-078, decision 6). Do not edit it by hand.",
    "",
    `- **Date:** ${input.date}`,
    `- **Candidate:** ${input.candidateLabel} (the pyrefly line of \`apps/codesearch/release-assets.txt\` in the checkout).`,
    firstSwitch
      ? "- **Pinned version:** none on the merge base, or the same as the candidate. The bar is the bar of the first switch: a named same share of at least 95% against scip-python on each repository, and no repository that scip-python indexes and pyrefly does not."
      : `- **Pinned version:** ${input.pinnedLabel} (the pyrefly line of \`release-assets.txt\` on the merge base with \`main\`). The bar is the bar of a version bump.`,
    "- **Oracle:** scip-python 0.6.8 with a 16,000 MB heap (`NODE_OPTIONS=--max-old-space-size=16000 scip-python index . --output <shard>`), the command line of codesearch before the switch.",
    `- **pyrefly command line:** \`${input.argv.join(" ")}\`, from \`preparePyreflyRun\` (the same function as codesearch).`,
    `- **Environment:** ${input.environment}`,
    "- **Checkouts:** GitHub tarballs at the commits below, without `.git`. When `pyproject.toml` gives no version, a `git` stub of the runner image gives scip-python the version `.`: without an answer of `git`, scip-python stops with an error.",
    "",
    `## Result: ${input.failures.length > 0 ? "FAIL" : input.partial ? "PARTIAL" : "PASS"}`,
    "",
  )
  if (input.partial)
    out.push(
      "This run has only some of the harness repositories, so it is not a pass of the bar.",
      "",
    )
  if (input.failures.length === 0)
    out.push("Each repository of this run meets the bar.")
  else for (const failure of input.failures) out.push(`- ${failure}`)
  out.push(
    "",
    "## Accuracy and memory",
    "",
    'Each share is against scip-python, as a share of the occurrences of scip-python. **Named** leaves out the fallback locals of scip-python (a `local N` with no definition in its document). The definition and reference columns are named same shares. Extra is a count of occurrences that only pyrefly has. A repository with a row "raw" has adjustments (see Adjustments): the bar uses the row above it.',
    "",
    "| Repository | Indexer | Exit | Documents | Wall s | Peak RSS MiB | Same, all | Same, named | Different, named | Missing, named | Extra, named | Definitions | References |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  )
  for (const result of results) {
    const reference = result.candidate.diff ?? result.pinned?.diff
    const oracleCells = [
      result.name,
      "scip-python 0.6.8",
      String(result.oracle.exitCode),
      reference ? integer(reference.referenceDocuments) : "—",
      result.oracle.wallSeconds.toFixed(1),
      mib(result.oracle.peakRssKiB),
      ...Array<string>(7).fill(""),
    ]
    out.push(`| ${oracleCells.join(" | ")} |`)
    if (result.pinned)
      out.push(
        runRow(
          result.name,
          result.pinned.label,
          result.pinned.run,
          result.pinned.diff,
        ),
      )
    out.push(
      runRow(
        result.name,
        result.candidate.label,
        result.candidate.run,
        result.candidate.diff,
      ),
    )
    if (result.candidate.rawDiff)
      out.push(
        runRow(
          result.name,
          `${result.candidate.label}, raw`,
          result.candidate.run,
          result.candidate.rawDiff,
        ),
      )
  }
  out.push(
    "",
    "## Shares by role",
    "",
    "The same, different and missing shares of the occurrences of scip-python, and the extra occurrences, for all occurrences and for the named occurrences, in total and for definitions and references.",
    "",
    "| Repository | Indexer | Occurrences | Role | Same | Different | Missing | Extra |",
    "| --- | --- | --- | --- | ---: | ---: | ---: | ---: |",
  )
  for (const { name, pinned, candidate } of results)
    for (const version of [pinned, candidate]) {
      if (!version) continue
      const rows: [string, Diff | undefined][] = [
        [version.label, version.diff],
        [`${version.label}, raw`, version.rawDiff],
      ]
      for (const [label, diff] of rows) {
        if (!diff) continue
        for (const [scope, total, byRole] of [
          ["all", diff.all, diff.allByRole],
          ["named", diff.named, diff.namedByRole],
        ] as const)
          for (const [role, counts] of [
            ["total", total],
            ["definitions", byRole.definition],
            ["references", byRole.reference],
          ] as const)
            out.push(
              `| ${name} | ${label} | ${scope} | ${role} | ${percent(share(counts.same, counts))} | ${percent(share(counts.different, counts))} | ${percent(share(counts.missing, counts))} | ${integer(counts.extra)} |`,
            )
      }
    }
  const adjusted = results.filter(({ candidate }) => candidate.adjustments)
  if (adjusted.length > 0) {
    out.push(
      "",
      "## Adjustments",
      "",
      'For these repositories, the row of the bar compares after the adjustments below. The row "raw" in the table compares without them.',
      "",
      "| Repository | Adjustment | Named same, raw | Named same, adjusted |",
      "| --- | --- | ---: | ---: |",
    )
    for (const { name, candidate } of adjusted) {
      const raw = candidate.rawDiff?.named
      const bar = candidate.diff?.named
      out.push(
        `| ${name} | ${(candidate.adjustments ?? []).join("<br>")} | ${raw ? percent(share(raw.same, raw)) : "—"} | ${bar ? percent(share(bar.same, bar)) : "—"} |`,
      )
    }
  }
  if (!firstSwitch) {
    out.push(
      "",
      `## ${input.candidateLabel} against ${input.pinnedLabel}`,
      "",
      "| Repository | Same | Different | Missing | Extra |",
      "| --- | ---: | ---: | ---: | ---: |",
    )
    for (const { name, candidateVersusPinned: diff } of results) {
      if (!diff) continue
      out.push(
        `| ${name} | ${percent(share(diff.all.same, diff.all))} | ${percent(share(diff.all.different, diff.all))} | ${percent(share(diff.all.missing, diff.all))} | ${integer(diff.all.extra)} |`,
      )
    }
  }
  out.push(
    "",
    "## Classes of differences against scip-python",
    "",
    "The cause classes of `scip_diff --causes python`, summed over the document languages, with the class of ADR-078 decision 7 where the cause class gives it. The samples in the diff output of each run name the cases of the other classes.",
    "",
  )
  // The classes of ADR-078 decision 7 for the cause classes of `scip_diff`.
  const decisionClass: Record<string, string> = {
    "fallback-local -> symbol": "1. fallback local",
    "fallback-local": "1. fallback local",
    "nested function in descriptor": "2. nested function",
    "doubled name": "3. error of scip-python",
    "symbol -> fallback-local": "6. unresolved import (pyrefly local)",
  }
  const versions = results.flatMap(({ name, pinned, candidate }) =>
    [pinned, candidate].flatMap((version) =>
      version?.diff ? [{ name, label: version.label, diff: version.diff }] : [],
    ),
  )
  for (const { name, label, diff } of versions) {
    const totals = new Map<string, number>()
    for (const { outcome, cause, count } of diff.causes) {
      const key = `${outcome}\t${cause}`
      totals.set(key, (totals.get(key) ?? 0) + count)
    }
    out.push(
      `### ${name}, ${label}`,
      "",
      `Fallback locals: scip-python ${integer(diff.fallbackLocals.reference)}, pyrefly ${integer(diff.fallbackLocals.candidate)}.`,
      "",
      "| Outcome | Cause class | Decision 7 class | Occurrences |",
      "| --- | --- | --- | ---: |",
    )
    for (const [key, count] of [...totals].sort((a, b) => b[1] - a[1])) {
      const [outcome, cause] = key.split("\t") as [string, string]
      out.push(
        `| ${outcome} | ${cause} | ${decisionClass[cause] ?? "not classed"} | ${integer(count)} |`,
      )
    }
    out.push("")
  }
  out.push(
    "## Repositories",
    "",
    "| Repository | Source | Commit |",
    "| --- | --- | --- |",
    ...results.map(
      ({ name, source, commit }) =>
        `| ${name} | [${source}](https://github.com/${source}) | \`${commit}\` |`,
    ),
    "",
  )
  return out.join("\n")
}
