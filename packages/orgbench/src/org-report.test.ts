import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, it } from "vitest"

/*
 * The report of the org of a user (`runner/report_html.py`, CTX-2118), run
 * with python3 on the records of a run folder. A user can share the report,
 * so it must hold no question, no answer and no transcript.
 */

const BENCH = new URL("../runner/", import.meta.url).pathname

/** One record of runs.jsonl. `claims` is the verdict of the panel. */
const run = (
  arm: string,
  task: string,
  trial: number,
  score: number,
  extra: object = {},
) =>
  JSON.stringify({
    runId: `${arm}-${task}-${trial}`,
    model: "sonnet",
    arm,
    task,
    trial,
    repos: 2,
    score,
    panel: { citation: score, claims: [score, score] },
    gatewayCostUsd: 0.1,
    claudeCodeCostUsd: null,
    server: {},
    answer: "The secret answer.",
    question: "The secret question?",
    ...extra,
  })

function report(ctx: readonly number[], tools: readonly number[]) {
  const dir = mkdtempSync(join(tmpdir(), "orgbench-org-report-"))
  writeFileSync(
    join(dir, "invocation.json"),
    JSON.stringify({
      twin: "acme",
      models: { sonnet: "anthropic/claude-sonnet-5-6" },
    }),
  )
  writeFileSync(
    join(dir, "runs.jsonl"),
    ctx
      .flatMap((score, index) => {
        const task = `acme-t5-server-${index}`
        return [
          // Two trials: the score of the task is their mean.
          run("ctx", task, 1, score - 0.1, { server: { modelCostUsd: 0.05 } }),
          run("ctx", task, 2, score + 0.1, { server: { modelCostUsd: 0.05 } }),
          run("tools", task, 1, tools[index] ?? 0),
          run("checkout", task, 1, 0),
          run("oracle", task, 1, 0.9),
        ]
      })
      .join("\n"),
  )
  execFileSync("python3", [
    "-c",
    "import sys; sys.path.insert(0, sys.argv[1]); from report_html import write_html; write_html(sys.argv[2])",
    BENCH,
    dir,
  ])
  return readFileSync(join(dir, "report.html"), "utf8")
}

it("gives the paired difference, its interval and the smallest difference that the run can find, with no text of a question or an answer", () => {
  // The differences are 0.4, 0.2 and 0.3: mean 0.3, standard deviation 0.1,
  // so the smallest difference is 2.8 × 0.1 / √3 = 0.16.
  const html = report([0.8, 0.6, 0.7], [0.4, 0.4, 0.4])
  expect(html).toContain("scored 0.700")
  expect(html).toContain("<b>+0.300</b>, with a 95% interval of [+0.2")
  expect(html).toContain("ctxpipe is ahead")
  expect(html).toContain("a difference of about 0.16 or more")
  expect(html).toContain("3 tasks prove that the run works")
  expect(html).toContain(
    "The model of the agent is anthropic/claude-sonnet-5-6.",
  )
  // The cost of ctxpipe holds the model calls of its search.
  expect(html).toContain("$0.150")
  expect(html).not.toMatch(/secret/)
})

it("says that a run shows no clear difference when the interval holds zero", () => {
  expect(report([0.8, 0.3], [0.4, 0.6])).toContain("no clear difference")
})
