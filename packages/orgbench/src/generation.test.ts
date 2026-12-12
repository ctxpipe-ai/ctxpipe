import { execFile, execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { describe, expect, it } from "vitest"

/*
 * A generation of OrgBench (`runner/run.py`, `record.py`,
 * `analyze.py`), run with python3: the BYOK check of each Claude generation
 * against a stand-in of the OpenRouter generation API, the order of the arms
 * of each task, and the row of each candidate build in the report.
 */

const BENCH = new URL("../runner/", import.meta.url).pathname

/** The generation records of the stand-in, by id; an id that is not here is 404. */
type Generation = { provider_name: string; is_byok: boolean }

async function byokCheck(
  records: Record<string, Generation>,
  ids: string[],
  { model = "anthropic/claude-haiku-5-5", unidentified = 0 } = {},
) {
  return withStandIn(
    records,
    "print(json.dumps(record.byok_check(json.loads(sys.argv[3]), sys.argv[4], unidentified=int(sys.argv[5]), api=sys.argv[2], token='model-key', wait_seconds=0)))",
    JSON.stringify(ids),
    model,
    String(unidentified),
  )
}

/** Runs `code` with the URL of a stand-in of the generation API in `sys.argv[2]`, and `args` after it. */
async function withStandIn(
  records: Record<string, Generation>,
  code: string,
  ...args: string[]
) {
  const asked: string[] = []
  // A node:http stand-in, not msw: the client is a python3 child process,
  // which msw cannot see.
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "", "http://stand-in")
    const id = url.searchParams.get("id") ?? ""
    asked.push(`${request.headers.authorization} ${url.pathname} ${id}`)
    const record = records[id]
    response.writeHead(record ? 200 : 404, {
      "content-type": "application/json",
    })
    response.end(JSON.stringify(record ? { data: { id, ...record } } : {}))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  try {
    const { stdout } = await promisify(execFile)("python3", [
      "-c",
      `import json, sys; sys.path.insert(0, sys.argv[1]); import record, run; ${code}`,
      BENCH,
      `http://127.0.0.1:${port}/api/v1/generation`,
      ...args,
    ])
    return { result: JSON.parse(stdout), asked }
  } finally {
    server.close()
  }
}

describe("the BYOK check of a run", () => {
  const byok = { provider_name: "Anthropic", is_byok: true }

  it("passes when each Claude generation came from Anthropic with the BYOK key", async () => {
    const { result, asked } = await byokCheck(
      { "gen-1-a": byok, "gen-2-b": byok },
      ["gen-1-a", "gen-2-b"],
    )
    expect(result).toEqual({
      generations: 2,
      checked: 2,
      notByok: [],
      unread: [],
    })
    expect(asked).toEqual([
      "Bearer model-key /api/v1/generation gen-1-a",
      "Bearer model-key /api/v1/generation gen-2-b",
    ])
  })

  it("fails a generation of another provider, of the account key, or with no record", async () => {
    const { result } = await byokCheck(
      {
        "gen-1-a": byok,
        // A forced route to Vertex: OpenRouter paid with its own key.
        "gen-2-b": { provider_name: "Google Vertex", is_byok: false },
        "gen-3-c": { provider_name: "Anthropic", is_byok: false },
      },
      ["gen-1-a", "gen-2-b", "gen-3-c", "gen-4-d", "../key"],
    )
    expect(result.checked).toBe(3)
    expect(result.notByok).toEqual([
      {
        id: "../key",
        provider: null,
        byok: null,
        reason: "not a generation id",
      },
      { id: "gen-2-b", provider: "Google Vertex", byok: false },
      { id: "gen-3-c", provider: "Anthropic", byok: false },
    ])
    // No record yet: the next invocation reads it again (`run.reread`).
    expect(result.unread).toEqual(["gen-4-d"])
  })

  it("reads a late record again at the next start, and counts the run when it shows the BYOK key", async () => {
    const late = {
      valid: false,
      invalidReasons: [
        "BYOK: a generation record of OpenRouter was not read yet",
      ],
      byok: { generations: 2, checked: 1, notByok: [], unread: ["gen-2-b"] },
    }
    // A run of the older runner, with the late id in `notByok`.
    const older = {
      valid: false,
      invalidReasons: [
        "BYOK: 1 Claude answers did not use the Anthropic key of the account",
      ],
      byok: {
        generations: 1,
        checked: 0,
        notByok: [
          {
            id: "gen-3-c",
            provider: null,
            byok: null,
            reason: "no generation record",
          },
        ],
      },
    }
    const missing = {
      valid: false,
      invalidReasons: [
        "BYOK: a generation record of OpenRouter was not read yet",
      ],
      byok: { generations: 1, checked: 0, notByok: [], unread: ["gen-4-d"] },
    }
    const { result } = await withStandIn(
      {
        "gen-2-b": byok,
        "gen-3-c": { provider_name: "Google Vertex", is_byok: false },
      },
      "runs = json.loads(sys.argv[3]); changed = run.reread(runs, api=sys.argv[2], token='model-key', wait_seconds=0); print(json.dumps([changed, runs]))",
      JSON.stringify([
        late,
        older,
        missing,
        { valid: true, invalidReasons: [], byok: null },
      ]),
    )
    const [changed, runs] = result
    expect(changed).toBe(true)
    expect(runs[0]).toEqual({
      valid: true,
      invalidReasons: [],
      byok: { generations: 2, checked: 2, notByok: [], unread: [] },
    })
    expect(runs[1].valid).toBe(false)
    expect(runs[1].byok.notByok).toEqual([
      { id: "gen-3-c", provider: "Google Vertex", byok: false },
    ])
    expect(runs[1].invalidReasons).toEqual([
      "BYOK: 1 Claude answers did not use the Anthropic key of the account",
    ])
    expect(runs[2]).toEqual(missing)
    expect(runs[3]).toEqual({ valid: true, invalidReasons: [], byok: null })
  })

  it("fails a run whose gateway had an answer with no generation id", async () => {
    const { result } = await byokCheck({ "gen-1-a": byok }, ["gen-1-a"], {
      unidentified: 2,
    })
    expect(result.notByok).toEqual([
      {
        id: null,
        provider: null,
        byok: null,
        reason: "2 answers with no generation id",
      },
    ])
  })

  it("does not check a model that is not Claude", async () => {
    const { result, asked } = await byokCheck({}, ["gen-1-a"], {
      model: "openai/gpt-6",
    })
    expect(result).toBeNull()
    expect(asked).toEqual([])
  })

  it("fails a Claude answer through a model host that is not OpenRouter, which has no record to read", () => {
    const check = (answers: string[]) =>
      JSON.parse(
        python(
          "import os, record; os.environ.pop('ANTHROPIC_BASE_URL', None); print(json.dumps(record.byok_check(json.loads(sys.argv[2]), 'anthropic/claude-haiku-5-5', token='model-key')))",
          JSON.stringify(answers),
        ),
      )
    expect(check(["gen-1-a"]).notByok).toEqual([
      {
        id: null,
        provider: null,
        byok: null,
        reason:
          "1 Claude answers, and the model key is not an OpenRouter key: no generation record to read",
      },
    ])
    // A run with no answer (a harness that never reached the gateway) has nothing to check.
    expect(check([])).toEqual({
      generations: 0,
      checked: 0,
      notByok: [],
      unread: [],
    })
  })
})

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

describe("a generation", () => {
  it("stops when the MCP server of one build refused five of its runs in a row", () => {
    const refused = {
      errorClass: "refused",
      invalidReasons: [
        "the MCP server refused 2 requests (HTTP 429: 2), so the bench key is rate limited or not accepted; the agent made 0 MCP calls",
      ],
    }
    const counted = { errorClass: null, invalidReasons: [] }
    const builds = [
      ...Array(4).fill(["kept", refused]),
      // A run of another build does not end the streak of the kept build.
      ["c1", counted],
      ["kept", refused],
      // A counted run of a build ends its streak.
      ...Array(4).fill(["c1", refused]),
      ["c1", counted],
      ["c1", refused],
    ]
    const stops = JSON.parse(
      python(
        "import run; streaks = {}; print(json.dumps([run.refusal_stop(streaks, build, r) for build, r in json.loads(sys.argv[2])]))",
        JSON.stringify(builds),
      ),
    )
    expect(stops.slice(0, 5)).toEqual([null, null, null, null, null])
    expect(stops[5]).toBe(
      "stop: the MCP server of build kept refused 5 runs in a row (the MCP server refused 2 requests (HTTP 429: 2), so the bench key is rate limited or not accepted; the agent made 0 MCP calls); see the log of its backend (stack.sh: ~/.cache/ctxpipe-bench/stack/backend-kept.log), fix the backend or the key, and run again: the refused runs run again",
    )
    expect(stops.slice(6)).toEqual([null, null, null, null, null, null])
  })

  it("counts the measured agent spend of a run that a stopped invocation left, and the reserve of its other parts", () => {
    const dir = mkdtempSync(join(tmpdir(), "orgbench-stopped-"))
    const gateway = (
      name: string,
      reserve: number,
      spend?: object,
      cap?: number,
    ) => {
      mkdirSync(join(dir, name))
      writeFileSync(join(dir, name, "reserve.txt"), String(reserve))
      if (cap !== undefined)
        writeFileSync(join(dir, name, "cap.txt"), String(cap))
      if (spend)
        writeFileSync(join(dir, name, "spend.json"), JSON.stringify(spend))
      return join(dir, name)
    }
    const cost = (path: string, runCap: string) =>
      Number(
        python(
          "import run; from pathlib import Path; print(run.stopped_cost(Path(sys.argv[2]), {'models': {'sonnet': {'runCapUsd': 1}}}, json.loads(sys.argv[3])))",
          path,
          runCap,
        ),
      )
    // The agent part of the reserve (the run cap) becomes the spend of the gateway.
    expect(
      cost(gateway("bench-sonnet-ctx-kept-a", 1.92, { usd: 0.25 }), "null"),
    ).toBeCloseTo(1.17)
    expect(
      cost(gateway("bench-sonnet-ctx-kept-b", 1.42, { usd: 0.1 }), "0.5"),
    ).toBeCloseTo(1.02)
    // The cap of the run itself, not a higher cap of the next invocation.
    expect(
      cost(gateway("bench-sonnet-ctx-kept-e", 1.42, { usd: 0.1 }, 0.5), "1"),
    ).toBeCloseTo(1.02)
    // No spend file, or a model with no known cap: the full reserve.
    expect(cost(gateway("bench-sonnet-ctx-kept-c", 1.92), "null")).toBe(1.92)
    expect(
      cost(gateway("bench-opus-ctx-kept-d", 1.92, { usd: 0.1 }), "null"),
    ).toBe(1.92)
  })

  it("holds the caps of the parts of a run, or with --run-reserve-usd the floor, then the cost of the dearest run", () => {
    const run = (usd: number, extra: object = {}) => ({
      gatewayCostUsd: usd,
      claudeCodeCostUsd: null,
      runCapUsd: 1,
      server: {},
      panelCostUsd: 0.05,
      ...extra,
    })
    const reserve = (floor: number | null, ...runs: object[]) =>
      Number(
        python(
          "import run; print(run.run_reserve(1.8, *json.loads(sys.argv[2])))",
          JSON.stringify([floor, runs]),
        ),
      )
    expect(reserve(null, run(0.1))).toBe(1.8)
    expect(reserve(0.6)).toBe(0.6)
    expect(reserve(0.6, run(0.1))).toBe(0.6)
    // A run from the cache cost nothing in this folder.
    expect(reserve(0.6, run(0.9, { cached: true }))).toBe(0.6)
    expect(reserve(0.6, run(0.1), run(0.9))).toBeCloseTo(0.95)
    expect(reserve(0.6, run(2))).toBe(1.8)
  })

  it("gives each CTX arm its turn to run first, task by task", () => {
    const arms = ["b1plus", "ctx:kept", "ctx:c1", "ctx:c2"]
    const order = JSON.parse(
      python(
        "import run; print(json.dumps([run.interleaved(json.loads(sys.argv[2]), i) for i in range(3)]))",
        JSON.stringify(arms),
      ),
    )
    expect(order).toEqual([
      ["b1plus", "ctx:kept", "ctx:c1", "ctx:c2"],
      ["b1plus", "ctx:c1", "ctx:c2", "ctx:kept"],
      ["b1plus", "ctx:c2", "ctx:kept", "ctx:c1"],
    ])
  })

  it("gives each agent at a time its own bench key, and refuses more than four agents on one key", () => {
    const keys = (value: string, concurrency: number) =>
      execFileSync(
        "python3",
        [
          "-c",
          "import json, sys; sys.path.insert(0, sys.argv[1]); import run\ntry:\n  print(json.dumps(run.agent_keys(sys.argv[2], int(sys.argv[3]))))\nexcept SystemExit as stop:\n  print(json.dumps(str(stop)))",
          BENCH,
          value,
          String(concurrency),
        ],
        { encoding: "utf8" },
      )
    // One key: each agent uses it, up to four agents.
    expect(JSON.parse(keys("org-key", 4))).toEqual([
      "org-key",
      "org-key",
      "org-key",
      "org-key",
    ])
    expect(JSON.parse(keys("org-key", 8))).toMatch(
      /8 agents at a time need one key for each agent/,
    )
    expect(JSON.parse(keys("", 2))).toMatch(/CTXPIPE_API_KEY is not set/)
    // A list: one key for each agent, also for eight agents.
    const eight = Array.from({ length: 8 }, (_, i) => `user-key-${i + 1}`)
    expect(JSON.parse(keys(eight.join(","), 8))).toEqual(eight)
    expect(JSON.parse(keys("user-key-1,user-key-2", 3))).toMatch(
      /has 2 keys for 3 agents at a time/,
    )
  })

  it("reports one row for each candidate with its keep rule, and names the top candidates", () => {
    const dir = mkdtempSync(join(tmpdir(), "orgbench-generation-"))
    const tasks = join(dir, "tasks")
    const ids = Array.from({ length: 12 }, (_, i) => `task-${i}`)
    for (const [i, id] of ids.entries()) {
      mkdirSync(join(tasks, id), { recursive: true })
      writeFileSync(
        join(tasks, id, "task.toml"),
        `[metadata]\nfamily = "${i < 3 ? "T12" : "T1"}"\nrepos = ["zulip/zulip"]\n`,
      )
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
          c1: build("more-adoption", "b".repeat(40)),
          c2: build("worse-score", "c".repeat(40)),
          c3: build("same", "d".repeat(40)),
          // Each run of c4 is invalid: no counted run.
          c4: build("all-invalid", "e".repeat(40)),
        },
      }),
    )
    // c1: the same score, and an MCP call on each task (a process win).
    // c2: a lower score on each task. c3: the same as the kept build.
    const run = (arm: string, task: string, i: number) => {
      const score =
        arm === "ctx:c2" ? 0.2 : i % 3 === 0 ? 1 : i % 3 === 1 ? 0.5 : 0
      const calls = arm === "ctx:c1" || i % 2 === 0 ? 3 : 0
      return {
        runId: `${arm}-${task}`,
        model: "haiku",
        arm,
        task,
        trial: 1,
        repos: 8,
        score,
        valid: true,
        errorClass: null,
        toolCalls: { mcp__ctxpipe__search_knowledge: calls },
        mcpCalls: calls,
        argErrors: 0,
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        gatewayCostUsd: 0.01,
        runCapUsd: 0.3,
        server: {},
        wallSeconds: 1,
        agentSeconds: 1,
        turns: 1,
        toolSearch: arm !== "ctx:kept-no-tool-search",
      }
    }
    const arms = [
      "ctx:kept",
      "ctx:c1",
      "ctx:c2",
      "ctx:c3",
      "ctx:kept-no-tool-search",
    ]
    writeFileSync(
      join(dir, "runs.jsonl"),
      arms
        .flatMap((arm) =>
          ids.map((task, i) => JSON.stringify(run(arm, task, i))),
        )
        .join("\n"),
    )
    python(
      "import analyze; from pathlib import Path; analyze.write_report(Path(sys.argv[2]))",
      dir,
    )
    const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"))
    const generation = report.groups[0].generation
    const rows = Object.fromEntries(
      generation.rows.map((row: { arm: string }) => [row.arm, row]),
    )
    expect(rows["ctx:c1"]).toMatchObject({
      ref: "more-adoption",
      verdict: "keep",
      adoption: 1,
      argErrorRate: 0,
      usdPerTask: 0.01,
    })
    expect(rows["ctx:c2"].verdict).toBe("reject")
    expect(rows["ctx:c2"].keep.guards[0].state).toBe("inferior")
    expect(rows["ctx:c3"].verdict).toBe("inconclusive")
    expect(rows["ctx:c3"].keep.reasons).toContain("no L0 or L2-process win")
    // The diagnostic arm changes the harness, so it has no verdict.
    expect(rows["ctx:kept-no-tool-search"]).toMatchObject({
      ref: "origin/main",
      verdict: "diagnostic",
    })
    expect(
      report.groups[0].arms["ctx:kept-no-tool-search"].toolSearchRuns,
    ).toBe(0)
    expect(report.groups[0].arms["ctx:kept"].toolSearchRuns).toBe(12)
    // A candidate with no counted run has a row, and is never a top one.
    expect(rows["ctx:c4"]).toMatchObject({
      ref: "all-invalid",
      verdict: "inconclusive",
      keep: null,
    })
    expect(generation.top).toEqual(["ctx:c1", "ctx:c3"])
    const markdown = readFileSync(join(dir, "report.md"), "utf8")
    expect(markdown).toContain(
      "`run.py --tier holdout --kept origin/main --candidate more-adoption --candidate same --out RUN`",
    )
    expect(markdown).toContain(
      "- ctx:c4: no counted run: each run is invalid or has an unresolved infrastructure error.",
    )
  })
})
