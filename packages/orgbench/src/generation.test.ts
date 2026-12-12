import { execFile, execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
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

  it("waits at the end of a batch for a late record, and else says to run the command again", async () => {
    const waits = (id: string) => ({
      runId: id,
      model: "sonnet",
      arm: "ctx",
      task: id,
      trial: 1,
      repos: "all",
      valid: false,
      errorClass: null,
      invalidReasons: [
        "BYOK: a generation record of OpenRouter was not read yet",
      ],
      byok: { generations: 1, checked: 0, notByok: [], unread: [id] },
    })
    const failed = {
      ...waits("other"),
      invalidReasons: ["no span"],
      byok: { generations: 1, checked: 1, notByok: [], unread: [] },
    }
    const batch = async (
      records: Record<string, Generation>,
      ...runs: unknown[]
    ) => {
      const file = join(mkdtempSync(join(tmpdir(), "orgbench-late-")), "runs")
      const { result } = await withStandIn(
        records,
        `import io, contextlib, pathlib
text, runs = io.StringIO(), json.loads(sys.argv[3])
with contextlib.redirect_stdout(text):
    code = run.late_records(runs, pathlib.Path(sys.argv[4]), api=sys.argv[2], token="model-key", wait_seconds=2, pause=0.2)
print(json.dumps([code, text.getvalue()]))`,
        JSON.stringify(runs),
        file,
      )
      const saved = existsSync(file)
        ? readFileSync(file, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line).valid)
        : []
      return { code: result[0], text: result[1], saved }
    }
    const records: Record<string, Generation> = {}
    setTimeout(() => {
      records["gen-1-a"] = byok
    }, 900)
    // The record comes during the wait.
    expect(await batch(records, waits("gen-1-a"))).toMatchObject({
      code: null,
      saved: [true],
    })
    const late = await batch({}, waits("gen-2-b"))
    expect(late).toMatchObject({ code: 75, saved: [false] })
    expect(late.text).toContain(
      "Run the same command again in a few minutes; it spends nothing more.",
    )
    // Another run has to run again: that costs money.
    for (const runs of [
      [waits("gen-2-b"), failed],
      [{ ...waits("gen-2-b"), errorClass: "infra" }],
    ])
      expect((await batch({}, ...runs)).text).toMatch(/in a few minutes\.\n$/)
    expect(
      await batch(
        { "gen-3-c": { provider_name: "Google Vertex", is_byok: false } },
        waits("gen-3-c"),
      ),
    ).toMatchObject({ code: 4, saved: [false] })
    expect(await batch({}, { ...failed, valid: true })).toMatchObject({
      code: null,
      text: "",
    })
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

describe("the spend cap of an invocation with --run-total-usd", () => {
  /**
   * Runs `run.py` on the arm checkout of Flink tasks. Only the environment
   * is fake: `harbor` spends `agentUsd` of the gateway budget of its run (or
   * all of it, and then the gateway refuses a request), and `node` is a judge
   * that spends `judgeUsd`, or all of its cap. The corpus is empty folders.
   */
  function invocation(scenario: {
    capUsd: number
    agentUsd: number
    judgeUsd: number
    /** The task whose agent wants more than any budget. */
    greedy?: string
    tasks: string[]
  }) {
    const home = mkdtempSync(join(tmpdir(), "orgbench-cap-"))
    const bin = join(home, "bin")
    mkdirSync(bin)
    const script = (name: string, text: string) =>
      writeFileSync(join(bin, name), text, { mode: 0o755 })
    const python3 = execFileSync(
      "python3",
      ["-c", "import sys; print(sys.executable)"],
      { encoding: "utf8" },
    ).trim()
    // run.py finds harbor beside its Python.
    script("docker", "#!/bin/sh\nexit 0\n")
    script("kingfisher", "#!/bin/sh\ncat >/dev/null\n")
    script(
      "harbor",
      `#!${python3}
import json, os, sys, time
from pathlib import Path
config = json.loads(Path(sys.argv[sys.argv.index("--config") + 1]).read_text())
budget, out = float(os.environ["MODEL_GATEWAY_BUDGET_USD"]), Path(os.environ["MODEL_GATEWAY_OUT"])
greedy = ${JSON.stringify(scenario.greedy ?? "no task")} in config["job_name"]
want = 9 if greedy else ${scenario.agentUsd}
(out / "spend.json").write_text(json.dumps({"usd": min(want, budget), "requests": 3, "refused": int(want > budget)}))
assert os.environ["MODEL_GATEWAY_STRICT"] == "1"
trial = Path(config["jobs_dir"]) / config["job_name"] / "trial"
(trial / "agent").mkdir(parents=True)
(trial / "verifier").mkdir()
(trial / "agent" / "claude-code.txt").write_text(json.dumps({"type": "result", "subtype": "success", "num_turns": 3}))
(trial / "verifier" / "reward.txt").write_text("0")
(trial / "verifier" / "facts.json").write_text(json.dumps({"needsPanel": True, "answer": "So."}))
time.sleep(1.1)
`,
    )
    script(
      "node",
      `#!${python3}
import json, sys
arg = lambda name: sys.argv[sys.argv.index(name) + 1]
open(arg("--out"), "w").write(json.dumps({"spentUsd": min(${scenario.judgeUsd}, float(arg("--cap-usd"))), "reward": 0.5, "claims": [0.5], "citation": 0.5}))
`,
    )
    const out = join(home, "out")
    const code = `import os, sys
sys.path.insert(0, sys.argv.pop(1))
sys.executable = "${join(bin, "python3")}"
import corpus, run
run.version = lambda name: "1.0"
twin = corpus.load_twin("flink-v1")
for r in corpus.plan_repositories(twin) + [{"source": twin["context"]["repo"], "sha": twin["context"]["sha"]}]:
    (corpus.CACHE / "trees" / f"{r['source'].replace('/', '__')}@{r['sha']}").mkdir(parents=True)
sys.exit(run.main())`
    const result = spawnSync(
      python3,
      [
        "-c",
        code,
        BENCH,
        ...["--twin", "flink-v1", "--models", "sonnet", "--arms", "checkout"],
        ...["--tasks", scenario.tasks.join(","), "--concurrency", "4"],
        ...["--run-total-usd", "1", "--cap-usd", String(scenario.capUsd)],
        ...["--out", out],
      ],
      {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: home,
          ANTHROPIC_API_KEY: "direct-key",
          OPENROUTER_API_KEY: "openrouter-key",
          MODEL_PROVIDER_ALLOWLIST: "azure",
        },
        encoding: "utf8",
      },
    )
    const runs = existsSync(join(out, "runs.jsonl"))
      ? readFileSync(join(out, "runs.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : []
    const spent = runs.reduce(
      (sum, run) => sum + run.gatewayCostUsd + (run.panelCostUsd ?? 0),
      0,
    )
    return { ...result, runs, spent }
  }
  const TASKS = readdirSync(
    new URL("../tasks/flink-v1/", import.meta.url),
  ).filter((name) => name.startsWith("flink-t5"))
  const dev = TASKS.filter((name) =>
    readFileSync(
      new URL(`../tasks/flink-v1/${name}/task.toml`, import.meta.url),
      "utf8",
    ).includes('split = "dev"'),
  )

  it("never spends more than the cap, also when each agent and each judge spends all that it may", () => {
    const { runs, spent, status, stdout, stderr } = invocation({
      capUsd: 3.5,
      agentUsd: 9,
      judgeUsd: 9,
      tasks: dev.slice(0, 4),
    })
    expect(stderr).toBe("")
    expect(stdout).toContain("stop: $")
    expect(status).toBe(3)
    expect(runs.length).toBeGreaterThanOrEqual(3)
    expect(spent).toBeGreaterThan(2.5)
    expect(spent).toBeLessThanOrEqual(3.5)
  })

  it("uses a small cap for many runs of the usual cost, and stops when no full run fits", () => {
    const { runs, spent, status } = invocation({
      capUsd: 1.5,
      agentUsd: 0.1,
      judgeUsd: 0.05,
      tasks: dev.slice(0, 8),
    })
    expect(status).toBe(3)
    // At the sum of the caps ($1.80), not one run would start.
    expect(runs.length).toBeGreaterThanOrEqual(4)
    expect(runs.every((run) => run.valid)).toBe(true)
    expect(1.5 - spent).toBeLessThan(1)
  })

  it("runs a run that its smaller cap stopped again with the full caps, and counts both costs", () => {
    const [first = "", greedy = ""] = dev
    const { runs, status } = invocation({
      capUsd: 10,
      agentUsd: 0.1,
      judgeUsd: 0.05,
      greedy,
      tasks: [first, greedy],
    })
    expect(status).toBe(0)
    const of = (task: string) =>
      runs
        .filter((run) => run.task === task)
        .map(({ valid, gatewayCostUsd, invalidReasons }) => ({
          valid,
          gatewayCostUsd,
          invalidReasons,
        }))
    expect(of(first)).toEqual([
      { valid: true, gatewayCostUsd: 0.1, invalidReasons: [] },
    ])
    // The second attempt stops at the cap of the published runs: it counts.
    expect(of(greedy)).toEqual([
      {
        valid: false,
        gatewayCostUsd: 1,
        invalidReasons: [
          "the smaller cap of the run (--run-total-usd) stopped it",
        ],
      },
      { valid: true, gatewayCostUsd: 1, invalidReasons: [] },
    ])
  })
})
