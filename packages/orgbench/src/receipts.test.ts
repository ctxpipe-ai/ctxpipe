import { spawnSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { beforeEach, describe, expect, it } from "vitest"

import { RUNNER } from "./twin.ts"

/*
 * The publish gate of the OrgBench receipts (ADR-075 decision 14), run with
 * python3 on a made-up run folder, and the scan of the committed receipts.
 */

const TASK = "flink-t5-jira-flink-40708"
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
    runId: `${task}-${trial}`,
    arm: "tools-rovo",
    model: "sonnet",
    task,
    trial,
    score: 0.5,
    errorClass: null,
    gatewayCostUsd: 0.1,
    runCapUsd: 1,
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
      ...["--runs", join(dir, "runs")],
      ...["--site", join(dir, "site.json")],
      ...["--steps", join(dir, "steps.json")],
      ...["--out", join(dir, "out")],
    ],
    { encoding: "utf8" },
  )

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orgbench-receipts-"))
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
  for (const [runId, model] of [
    [`${TASK}-1`, "anthropic/claude-sonnet-5-6"],
    [`${TASK}-2`, "anthropic/claude-opus-5-6"],
  ])
    write(`runs/batch/configs/${runId}.json`, {
      agents: [
        {
          model_name: model,
          kwargs: { version: "2.1.332", max_turns: 40 },
        },
      ],
    })
})

describe("the receipts of OrgBench", () => {
  it("hold no key, no secret, no name of the private site, no transcript and no task that is not public", () => {
    const answer = `The page https://bench-site.atlassian.net/wiki/spaces/FLINK/pages/65601 of A Person Of The Site says ${TOKEN}\u2028and ends.`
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
      /^The page https:\/\/cwiki\.apache\.org\/confluence\/pages\/viewpage\.action\?pageId=298781093 of \[ATLASSIAN_SITE\] says \[REDACTED:key\]\u2028and ends\.$/,
    )
    expect(text).not.toMatch(/gen-1|trialDir|not-public/)
  })

  it("name the model and the cap of the same run, in each order of the records", () => {
    write(
      "runs/batch/runs.jsonl",
      [
        // A record of the cache: its config is in an earlier folder.
        { ...run(TASK, 0, "Cached."), runCapUsd: 0.3 },
        { ...run(TASK, 2, "Opus."), runCapUsd: 2 },
        run(TASK, 1, "Sonnet."),
      ]
        .map((record) => JSON.stringify(record))
        .join("\n"),
    )
    expect(receipts().stderr).toBe("")
    const step = JSON.parse(
      readFileSync(join(dir, "out", "step-99.json"), "utf8"),
    )
    expect(step.configs.batch).toMatchObject({
      model: "anthropic/claude-sonnet-5-6",
      runCapUsd: 1,
    })
  })

  it("are committed only with no key value: the scan changes no file", () => {
    const folder = join(RUNNER, "../receipts")
    const steps = JSON.parse(
      readFileSync(join(RUNNER, "receipts.json"), "utf8"),
    )
    const names = readdirSync(folder)
    expect(names.toSorted()).toEqual(
      [...Object.keys(steps), "summary"]
        .map((name) => `${name}.json`)
        .toSorted(),
    )
    const files = names.map((name) => readFileSync(join(folder, name), "utf8"))
    const scan = spawnSync(
      "python3",
      [
        "-c",
        "import json, sys; from publish import without_keys; texts = json.load(sys.stdin); print(without_keys(texts) == texts)",
      ],
      { cwd: RUNNER, encoding: "utf8", input: JSON.stringify(files) },
    )
    expect(scan.stderr).toBe("")
    expect(scan.stdout).toBe("True\n")
  })
})
