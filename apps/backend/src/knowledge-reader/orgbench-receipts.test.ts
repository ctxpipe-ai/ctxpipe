import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { beforeEach, describe, expect, it } from "vitest"

import { RUNNER } from "../../../../packages/orgbench/src/twin.ts"

/*
 * The publish gate of the OrgBench receipts (ADR-075 decision 14), run with
 * python3 on a made-up run folder. It is a backend test, because the gate
 * runs the secret scrub of the backend converter (ADR-072).
 */

const TASK = "flink-t5-jira-flink-40708"
const MODEL_KEY = "made-up-model-key-0123456789"
// In parts, so that no secret scan of this repository finds it.
const TOKEN = ["ghp", "Zq3vT8mKx1LwR7bNc5YhJ2sDf9GpA4uE6oVi"].join("_")

let dir: string
const write = (path: string, value: unknown) => {
  const file = join(dir, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value))
}
const run = (task: string, trial: number, answer: string) => {
  const trialDir = `runs/batch/jobs/${task}-${trial}`
  write(`${trialDir}/verifier/facts.json`, { answer })
  return {
    arm: "tools-rovo",
    model: "sonnet",
    task,
    trial,
    score: 0.5,
    errorClass: null,
    gatewayCostUsd: 0.1,
    panelCostUsd: 0.01,
    server: {},
    panel: { claims: [1, 0.5], citation: 0.5 },
    generations: ["gen-1"],
    trialDir: join(dir, trialDir),
  }
}
const receipts = () =>
  spawnSync(
    "python3",
    [
      join(RUNNER, "receipts.py"),
      ...["--keys", join(dir, "keys")],
      ...["--runs", join(dir, "runs")],
      ...["--site", join(dir, "site.json")],
      ...["--steps", join(dir, "steps.json")],
      ...["--out", join(dir, "out")],
    ],
    { encoding: "utf8" },
  )

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orgbench-receipts-"))
  write("keys", `MODEL_KEY=${MODEL_KEY}\n`)
  write("site.json", {
    site: "bench-site.atlassian.net",
    people: ["A Person Of The Site"],
    pages: { "298781093": "65601" },
    issues: {},
  })
  write("steps.json", {
    "step-99": {
      title: "A step",
      twin: "flink-v1",
      split: "dev",
      folders: ["batch"],
    },
  })
  write("runs/batch/invocation.json", {
    corpus: { repositories: ["apache/flink@abc"], context: "context@def" },
  })
  write("runs/batch/configs/one.json", {
    agents: [
      {
        model_name: "anthropic/claude-sonnet-5-5",
        kwargs: { version: "2.1.332", max_turns: 40, max_budget_usd: "1.00" },
      },
    ],
  })
})

describe("the receipts of OrgBench", () => {
  it("hold no key, no secret, no name of the private site, no transcript and no task that is not public", () => {
    const answer = `The page https://bench-site.atlassian.net/wiki/spaces/FLINK/pages/65601 of A Person Of The Site says ${MODEL_KEY} and ${TOKEN}.`
    write(
      "runs/batch/runs.jsonl",
      [run(TASK, 1, answer), run("flink-t5-not-public", 1, "Private.")]
        .map((record) => JSON.stringify(record))
        .join("\n"),
    )
    const result = receipts()
    expect(result.stderr).toBe("")
    const text = readFileSync(join(dir, "out", "step-99.json"), "utf8")
    const step = JSON.parse(text)
    expect(step.runs).toHaveLength(1)
    expect(step.runs[0]).toMatchObject({
      task: TASK,
      claims: [1, 0.5],
      costUsd: { agent: 0.1, judge: 0.01, server: 0 },
      config: "batch",
    })
    expect(step.runs[0].answer).toMatch(
      /^The page https:\/\/cwiki\.apache\.org\/confluence\/pages\/viewpage\.action\?pageId=298781093 of \[ATLASSIAN_SITE\] says \[MODEL_KEY\] and \[REDACTED:[^\]]+\]\.$/,
    )
    expect(text).not.toMatch(/gen-1|trialDir|not-public/)
  })

  it("are not written when the file of the keys holds no key", () => {
    write("runs/batch/runs.jsonl", JSON.stringify(run(TASK, 1, "So.")))
    write("keys", "MODEL_KEY=\n")
    const result = receipts()
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/NAME=VALUE for each key/)
  })
})
