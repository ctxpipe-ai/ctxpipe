import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

/*
 * The process metrics of an OrgBench generation (`evals/bench/analyze.py`,
 * `record.py`), run with python3: for each arm, the gold sources listed and
 * opened, the search hits opened, the linked items opened, the tool-search
 * round trips, the input errors, the failed tool calls, the empty results,
 * the turns, the time, the tokens and the cost of a run, and the delta of
 * each against the kept build, paired by task, with a bootstrap interval.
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
  calls: {
    name: string
    result: object | string
    isError?: boolean
    input?: object
  }[],
) =>
  calls
    .flatMap(({ name, result, isError, input }, i) => [
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: `call-${i}`,
              name,
              input: input ?? { q: "x" },
            },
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

/** The process facts of the transcript `claude-code.txt` of the task folder `dir` (`record.process_facts`). */
const processFacts = (dir: string) =>
  JSON.parse(
    python(
      "import record; from pathlib import Path; print(json.dumps(record.process_facts(record.transcript(Path(sys.argv[2]) / 'claude-code.txt')[4], Path(sys.argv[2]))))",
      dir,
    ),
  )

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
  {
    name: "mcp__ctxpipe__read_file",
    input: { ref: "a.md" },
    result: { ref: "a.md", content: "" },
  },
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

  it("leave out a record of an earlier recorder that has no transcript", () => {
    const facts = JSON.parse(
      python(
        "import analyze; print(json.dumps(analyze.with_facts({'task': 't', 'trialDir': '/no/such/trial'}, '/no/such/tasks')))",
      ),
    )
    expect(facts).toMatchObject({
      goldListed: null,
      goldOpened: null,
      searches: null,
      linkedOpened: null,
      emptyResults: null,
    })
  })

  it("count the gold sources that a run listed and opened, the hits it opened, and the linked items", () => {
    const dir = mkdtempSync(join(tmpdir(), "orgbench-facts-"))
    writeFileSync(
      join(dir, "task.toml"),
      `[metadata]
gold_context = ["github/issues/zulip/zulip/240.md", "chat/zulip/9/2476396.md", "repos/zulip/web/src/drafts.ts", "github/pulls/zulip/zulip/77--1.md"]
gold_urls = ["https://github.com/zulip/zulip/issues/240", "https://chat.zulip.org/#narrow/channel/9/near/2476396", "https://github.com/zulip/zulip/blob/x/web/src/drafts.ts", "https://github.com/zulip/zulip/pull/77"]
`,
    )
    const issue = "github/issues/zulip/zulip/240.md"
    const chat = "chat/zulip/9/2476396.md"
    writeFileSync(
      join(dir, "claude-code.txt"),
      transcriptOf([
        {
          name: "ToolSearch",
          input: { query: "select:mcp__ctxpipe__search_knowledge" },
          result: "loaded",
        },
        {
          name: "mcp__ctxpipe__search_knowledge",
          result: {
            hits: [
              // Issue 24044 is not issue 240.
              { ref: "github/issues/zulip/zulip/24044.md" },
              { ref: issue, linked: [{ ref: chat, relation: "LINKS_TO" }] },
            ],
          },
        },
        {
          name: "mcp__ctxpipe__read_file",
          input: { ref: issue },
          result: { ref: issue, content: "# Issue 240" },
        },
        {
          name: "mcp__ctxpipe__read_file",
          input: { ref: chat },
          result: { ref: chat, content: "# A topic" },
        },
        // A read that returns an error code reads nothing.
        {
          name: "mcp__ctxpipe__read_file",
          input: { ref: "repos/zulip/web/src/drafts.ts" },
          result: { code: "unknown_ref", message: "No such ref" },
        },
        {
          name: "mcp__ctxpipe__get_related",
          input: { ref: issue },
          result: { items: [] },
        },
        {
          name: "mcp__ctxpipe__search_code",
          result: "MCP error -32602: Input validation error",
          isError: true,
        },
        // A read that failed does not open the file.
        {
          name: "Read",
          input: { file_path: "/app/org/repos/zulip/web/src/drafts.ts" },
          result: "File does not exist.",
          isError: true,
        },
        // A search in the checkout lists the gold file; it does not open it.
        {
          name: "Bash",
          input: { command: "grep -rln drafts /app/org/repos/zulip/web/src" },
          result: "/app/org/repos/zulip/web/src/drafts.ts",
        },
        // The arm tools: a GitHub search, and a read of the gold pull request.
        {
          name: "mcp__github__search_pull_requests",
          result: {
            items: [{ html_url: "https://github.com/zulip/zulip/pull/77" }],
          },
        },
        {
          name: "mcp__github__pull_request_read",
          input: { owner: "zulip", repo: "zulip", pullNumber: 77 },
          result: "{}",
        },
      ]),
    )
    const facts = processFacts(dir)
    expect(facts).toEqual({
      goldListed: [
        issue,
        chat,
        "repos/zulip/web/src/drafts.ts",
        "github/pulls/zulip/zulip/77--1.md",
      ],
      goldOpened: [issue, chat, "github/pulls/zulip/zulip/77--1.md"],
      goldCount: 4,
      // Two ctxpipe hits and one GitHub result; the issue and the pull
      // request opened after their search.
      searches: [
        {
          tool: "search_knowledge",
          refs: [issue, "github/issues/zulip/zulip/24044.md"],
          opened: [issue],
        },
        {
          tool: "search_pull_requests",
          refs: ["zulip/zulip#77"],
          opened: ["zulip/zulip#77"],
        },
      ],
      linkedOpened: 1,
      followLinksCalls: 1,
      toolSearchCalls: 1,
      inputErrors: 1,
    })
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
        // A task with no gold source has no gold share.
        goldListed: i === 9 ? [] : kept ? ["a"] : ["a", "b"],
        goldOpened: i === 9 || kept ? [] : ["a"],
        goldCount: i === 9 ? 0 : 4,
        searches: [
          {
            tool: "search_knowledge",
            refs: ["a", "b", "c", "d"],
            opened: kept ? ["a"] : ["a", "b"],
          },
        ],
        linkedOpened: 0,
        followLinksCalls: 0,
        toolSearchCalls: kept ? 1 : 0,
        inputErrors: kept ? 1 : 0,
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
        // An earlier recorder: no process facts.
        for (const key of [
          "emptyResults",
          "goldListed",
          "goldOpened",
          "goldCount",
          "searches",
          "linkedOpened",
          "followLinksCalls",
          "toolSearchCalls",
          "inputErrors",
        ])
          delete record[key]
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
      goldListed: 0.25,
      goldOpened: 0,
      hitsOpened: 0.25,
      linkedOpened: 0,
      followLinksCalls: 0,
      toolSearchCalls: 1,
      inputErrors: 1,
      failedToolCalls: 2,
      emptyResults: 2,
      turns: 10,
      agentSeconds: 1,
      tokens: 2,
      costUsd: 0.1,
    })
    // Task 0 of c1: trial 1 and 2 each read the transcript: 3 empty
    // results, 1 hit that the run opened, 1 input error, and no gold source
    // in its task.
    expect(process.arms["ctx:c1"]).toMatchObject({
      emptyResults: 0.3,
      hitsOpened: 0.55,
      inputErrors: 0.1,
      goldListed: 0.5,
    })
    expect(process.paired["ctx:c1"]).toMatchObject({
      goldListed: { tasks: 8, delta: 0.25, ci95: [0.25, 0.25] },
      goldOpened: { tasks: 8, delta: 0.25, ci95: [0.25, 0.25] },
      hitsOpened: { tasks: 10, delta: 0.3 },
      toolSearchCalls: { tasks: 10, delta: -1, ci95: [-1, -1] },
      inputErrors: { tasks: 10, delta: -0.9 },
      failedToolCalls: { tasks: 10, delta: -2, ci95: [-2, -2] },
      emptyResults: { tasks: 10, delta: -1.7 },
      turns: { tasks: 10, delta: -2, ci95: [-2, -2] },
      costUsd: { tasks: 10, delta: -0.02, ci95: [-0.02, -0.02] },
    })
    expect(process.paired["ctx:kept"]).toBeUndefined()
    const markdown = readFileSync(join(dir, "report.md"), "utf8")
    // One heading for each metric, each with its delta column.
    expect(markdown).toContain(
      "| Arm | Gold listed | Δ (95% CI) | Gold opened | Δ (95% CI) | Hits opened per search | Δ (95% CI) | Linked items opened |",
    )
    expect(markdown).toContain("| ctx:kept | 0.25 | — | 0.0 | — | 0.25 | — |")
  })

  it("lists and opens a gold issue or chat topic through its source record", () => {
    const dir = mkdtempSync(join(tmpdir(), "orgbench-tools-record-"))
    writeFileSync(
      join(dir, "task.toml"),
      `[metadata]
gold_context = ["github/issues/zulip/zulip/24044.md", "chat/zulip/9/2476396.md", "repos/zulip/tools/setup/lang.json"]
gold_urls = ["https://github.com/zulip/zulip/issues/24044", "https://chat.zulip.org/#narrow/channel/9/near/2476396", "https://github.com/zulip/zulip/blob/x/tools/setup/lang.json"]
`,
    )
    const facts = (calls: [string, object, string][]) => {
      writeFileSync(
        join(dir, "claude-code.txt"),
        transcriptOf(
          calls.map(([name, input, result]) => ({ name, input, result })),
        ),
      )
      return processFacts(dir)
    }
    const zulip =
      "curl -s 'http://zulip-snapshot/api/v1/messages?anchor=newest&num_before=50&narrow=x'"
    const read = facts([
      [
        "mcp__github__search_issues",
        { query: "playground" },
        '{"items":[{"html_url":"https://github.com/zulip/zulip/issues/24044"}]}',
      ],
      [
        "mcp__github__issue_read",
        { owner: "zulip", repo: "zulip", issue_number: 24044 },
        "{}",
      ],
      ["Bash", { command: zulip }, '{"messages":[{"id": 2476396}]}'],
      [
        "Bash",
        { command: "sed -n 1,40p /app/org/repos/zulip/tools/setup/lang.json" },
        "{}",
      ],
    ])
    expect(read).toMatchObject({
      goldListed: [
        "github/issues/zulip/zulip/24044.md",
        "chat/zulip/9/2476396.md",
        "repos/zulip/tools/setup/lang.json",
      ],
      goldOpened: [
        "github/issues/zulip/zulip/24044.md",
        "chat/zulip/9/2476396.md",
        "repos/zulip/tools/setup/lang.json",
      ],
      goldCount: 3,
      searches: [
        {
          tool: "search_issues",
          refs: ["zulip/zulip#24044"],
          opened: ["zulip/zulip#24044"],
        },
      ],
    })
    // A longer number is not the message, and a longer issue number is not the issue.
    expect(
      facts([
        [
          "Bash",
          { command: zulip },
          '{"id": 24763961} github.com/zulip/zulip/issues/240441',
        ],
      ]),
    ).toMatchObject({ goldListed: [], goldOpened: [] })
  })
})
