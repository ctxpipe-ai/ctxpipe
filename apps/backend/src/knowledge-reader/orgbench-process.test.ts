import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

/*
 * The process metrics of an OrgBench generation (`evals/bench/analyze.py`,
 * `record.py`), run with python3: for each arm, the gold reach, the failed
 * tool calls, the empty results, the turns and the cost of a run, and the
 * delta of each against the kept build, paired by task, with a bootstrap
 * interval.
 */

const BENCH = new URL("../../evals/bench/", import.meta.url).pathname

const python = (code: string, ...args: string[]) =>
  execFileSync(
    "python3",
    [
      "-c",
      `import json, sys; sys.path.insert(0, sys.argv[1]); ${code}`,
      BENCH,
      ...args,
    ],
    { encoding: "utf8" },
  )

/** A Claude Code transcript with one MCP call and its result for each entry. */
const transcriptOf = (
  calls: { name: string; result: object | string; isError?: boolean }[],
) =>
  calls
    .flatMap(({ name, result, isError }, i) => [
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: `call-${i}`, name, input: { q: "x" } },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: `call-${i}`,
              is_error: isError,
              content: [
                {
                  type: "text",
                  text:
                    typeof result === "string"
                      ? result
                      : JSON.stringify(result),
                },
              ],
            },
          ],
        },
      },
    ])
    .map((event) => JSON.stringify(event))
    .join("\n")

const searchCalls = [
  { name: "mcp__ctxpipe__search_code", result: { files: [], excluded: [] } },
  {
    name: "mcp__ctxpipe__search_knowledge",
    result: { noRelevantMatch: "No relevant match", hits: [], skipped: 0 },
  },
  { name: "mcp__ctxpipe__list_files", result: { path: "", entries: [] } },
  {
    name: "mcp__ctxpipe__search_knowledge",
    result: { hits: [{ ref: "a.md" }] },
  },
  { name: "mcp__ctxpipe__read_file", result: { ref: "a.md", content: "" } },
  {
    name: "mcp__ctxpipe__search_code",
    result: "MCP error -32602: Input validation error",
    isError: true,
  },
  // A tool that is not MCP never counts.
  { name: "Grep", result: { files: [] } },
]

describe("the process metrics", () => {
  it("count the MCP searches and lists of a transcript that found nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "orgbench-transcript-"))
    writeFileSync(join(dir, "claude-code.txt"), transcriptOf(searchCalls))
    const empty = python(
      "import record; from pathlib import Path; print(record.transcript(Path(sys.argv[2]))[6])",
      join(dir, "claude-code.txt"),
    )
    expect(Number(empty)).toBe(3)
  })

  it("give each arm its metrics and its delta against the kept build, paired by task", () => {
    const dir = mkdtempSync(join(tmpdir(), "orgbench-process-"))
    const tasks = join(dir, "tasks")
    const ids = Array.from({ length: 10 }, (_, i) => `task-${i}`)
    for (const id of ids) {
      mkdirSync(join(tasks, id), { recursive: true })
      writeFileSync(join(tasks, id, "task.toml"), `[metadata]\nfamily = "T1"\n`)
    }
    const build = (ref: string, sha: string) => ({
      ref,
      sha,
      mcpUrl: "http://host.docker.internal:3670/mcp",
      telemetryEnv: "local-bench-x",
    })
    writeFileSync(
      join(dir, "invocation.json"),
      JSON.stringify({
        twin: "zulip-v2",
        tasksDir: tasks,
        tier: "dev",
        aggregateOnly: false,
        mcpUrl: "http://host.docker.internal:3670/mcp",
        builds: {
          kept: build("origin/main", "a".repeat(40)),
          c1: build("more-files", "b".repeat(40)),
        },
      }),
    )
    // A record of an earlier recorder has no `emptyResults`: the analyzer
    // counts them from the transcript of its trial folder.
    const trialDir = join(dir, "jobs", "c1-task-0", "trial")
    mkdirSync(join(trialDir, "agent"), { recursive: true })
    writeFileSync(
      join(trialDir, "agent", "claude-code.txt"),
      transcriptOf(searchCalls),
    )
    const run = (arm: string, task: string, i: number, trial: number) => {
      const kept = arm === "ctx:kept"
      const record: Record<string, unknown> = {
        runId: `${arm}-${task}-${trial}`,
        model: "haiku",
        arm,
        task,
        trial,
        repos: 8,
        score: 0.5,
        valid: true,
        errorClass: null,
        toolCalls: { mcp__ctxpipe__search_knowledge: 3 },
        mcpCalls: 3,
        // A task with no gold source has no gold reach.
        goldSeen: i === 9 ? [] : kept ? ["a"] : ["a", "b"],
        goldCount: i === 9 ? 0 : 4,
        mcpErrors: kept ? { schema: 1, unknown_ref: 1 } : {},
        argErrors: kept ? 1 : 0,
        emptyResults: kept ? 2 : 0,
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        gatewayCostUsd: kept ? 0.1 : 0.08,
        runCapUsd: 0.3,
        server: {},
        wallSeconds: 1,
        agentSeconds: 1,
        turns: kept ? 10 : 8,
        trialDir: join(dir, "jobs", `${arm}-${task}`, "trial"),
      }
      if (arm === "ctx:c1" && i === 0) {
        delete record.emptyResults
        record.trialDir = trialDir
      }
      return JSON.stringify(record)
    }
    writeFileSync(
      join(dir, "runs.jsonl"),
      ["ctx:kept", "ctx:c1"]
        .flatMap((arm) =>
          ids.flatMap((task, i) => [
            run(arm, task, i, 1),
            run(arm, task, i, 2),
          ]),
        )
        .join("\n"),
    )
    python(
      "import analyze; from pathlib import Path; analyze.write_report(Path(sys.argv[2]))",
      dir,
    )
    const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"))
    const process = report.groups[0].processMetrics
    expect(process.arms["ctx:kept"]).toEqual({
      goldReach: 0.25,
      failedToolCalls: 2,
      emptyResults: 2,
      turns: 10,
      costUsd: 0.1,
    })
    // Task 0 of c1: trial 1 and 2 each read the transcript with 3 empty results.
    expect(process.arms["ctx:c1"].emptyResults).toBe(0.3)
    expect(process.paired["ctx:c1"]).toEqual({
      goldReach: { tasks: 9, delta: 0.25, ci95: [0.25, 0.25] },
      failedToolCalls: { tasks: 10, delta: -2, ci95: [-2, -2] },
      emptyResults: {
        tasks: 10,
        delta: -1.7,
        ci95: expect.any(Array),
      },
      turns: { tasks: 10, delta: -2, ci95: [-2, -2] },
      costUsd: { tasks: 10, delta: -0.02, ci95: [-0.02, -0.02] },
    })
    expect(process.paired["ctx:kept"]).toBeUndefined()
    const markdown = readFileSync(join(dir, "report.md"), "utf8")
    expect(markdown).toContain(
      "| ctx:kept | 0.25 | — | 2.0 | — | 2.0 | — | 10.0 | — | 0.1 | — |\n| ctx:c1 | 0.5 | 0.25 [0.25, 0.25] (n=9) | 0.0 | -2.0 [-2.0, -2.0] (n=10) | 0.3 | -1.7 [",
    )
  })
})
