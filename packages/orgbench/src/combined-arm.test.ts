import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { describe, expect, it } from "vitest"

/*
 * The arm `tools+ctx` of OrgBench (OrgBench 1.1): the vendor source tools of
 * the arm `tools` and the ctxpipe MCP of the arm `ctx` in one run. It
 * measures what ctxpipe adds to the tools that a team already has. The
 * tests use the three public seams of the runner, with python3 and no
 * network: the job config that `run.py` gives Harbor (the Zulip twin and a
 * twin with a store), the record that `record.py` makes from a transcript,
 * and the report and the keep rule of `analyze.py`.
 */

const BENCH = new URL("../runner/", import.meta.url).pathname
const COMBINED = "tools+ctx"
const NEUTRAL = "tools-neutral"
const TASK = "zulip-t5-zulip-terminal-1663"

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

const write = (path: string, value: string | object) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value))
}

type Server = { name: string; url: string }
type Job = {
  job_name: string
  extra_instructions: string[]
  environment: {
    extra_docker_compose: string[]
    mounts: object[]
  }
  agents: Array<{
    model_name: string
    kwargs: Record<string, string>
    extra_allowed_hosts: string[]
    mcp_servers: Server[]
    env?: object
  }>
}

/** The job config, the Harbor environment and the preamble of each arm on one twin. */
function jobs(twin: string, arms: string[], store?: string) {
  return JSON.parse(
    python(
      `import os, run
from pathlib import Path
from types import SimpleNamespace
config = json.load(open(run.BENCH / "arms.json"))
twin = dict(config["twins"][sys.argv[2]])
if sys.argv[4]:
    twin["store"] = sys.argv[4]
args = SimpleNamespace(out=Path("/runs/x"))
model = config["models"]["haiku"]
task = run.BENCH.parent / "tasks" / "zulip-v2" / "${TASK}"
os.environ.update(ANTHROPIC_BASE_URL="https://example.invalid", ANTHROPIC_AUTH_TOKEN="model-key")
endpoint = {"url": "http://host.docker.internal:3670/mcp", "telemetry": "local-bench-kept"}
out = {}
for name in json.loads(sys.argv[3]):
    arm = config["arms"][name.split(":")[0]]
    env = run.harbor_env(args, config, twin, arm, model, "r1", endpoint if arm["mcp"] else None, Path("/corpus/view"), "bench-key")
    out[name] = {
        "job": run.job_config(args, config, twin, name, arm, model, task, "r1", Path("/corpus/view")),
        "env": {k: v for k, v in env.items() if k.startswith(("SOURCE_TWIN", "STORE_TWIN", "GITHUB_SNAPSHOT", "ATLASSIAN_SNAPSHOT", "MCP_PROXY"))},
        "proxied": run.proxied(arm),
    }
    out[name]["servers"] = run.checked_servers(arm, out[name]["job"])
    out[name]["preamble"] = out[name]["job"]["extra_instructions"][0]
print(json.dumps(out))`,
      twin,
      JSON.stringify(arms),
      store ?? "",
    ),
  ) as Record<
    string,
    {
      job: Job
      env: Record<string, string>
      preamble: string
      proxied: boolean
      servers: string[] | null
    }
  >
}

const names = (job: Job) => job.agents[0]?.mcp_servers.map((s) => s.name)
const files = (job: Job) =>
  job.environment.extra_docker_compose.map((f) => f.split("/").at(-1))

describe("the runner of the arm tools+ctx", () => {
  it("gives the agent the vendor tools of the arm tools and the ctxpipe MCP, with the same checkout, budgets and settings", () => {
    const result = jobs("zulip-v2", ["tools", NEUTRAL, "ctx", COMBINED])
    const { tools, ctx } = result
    const neutral = result[NEUTRAL]
    const combined = result[COMBINED]
    if (!tools || !neutral || !ctx || !combined)
      throw new Error("an arm is missing")
    // The neutral baseline is the arm tools with its sources sentence only.
    // Only the preamble (extra_instructions) differs.
    const job = (j: Job) => ({ ...j, extra_instructions: undefined })
    expect(job(neutral.job)).toEqual(job(tools.job))
    expect(neutral.env).toEqual(tools.env)
    expect(neutral.proxied).toBe(false)
    // Both arms of the pair check that each of their servers was there; the arm tools does not.
    expect([tools.servers, neutral.servers, combined.servers]).toEqual([
      null,
      ["github"],
      ["github", "ctxpipe"],
    ])
    // Both servers: the source tools of the arm tools and the MCP proxy of ctxpipe.
    expect(names(combined.job)).toEqual(["github", "ctxpipe"])
    expect(combined.job.agents[0]?.mcp_servers).toEqual([
      ...(tools.job.agents[0]?.mcp_servers ?? []),
      ...(ctx.job.agents[0]?.mcp_servers ?? []),
    ])
    expect(files(combined.job)).toEqual([
      "model-gateway.yaml",
      "egress-sidecar.yaml",
      "mcp-proxy.yaml",
      "source-tools.yaml",
    ])
    expect(combined.job.agents[0]?.extra_allowed_hosts).toEqual([
      "ctxpipe-model-gateway",
      "ctxpipe-mcp-proxy",
      "github-snapshot",
      "zulip-snapshot",
    ])
    // The same checkout, model, budgets and Claude Code settings as the arm tools.
    expect(combined.job.environment.mounts).toEqual(
      tools.job.environment.mounts,
    )
    expect(combined.job.agents[0]?.kwargs).toEqual(tools.job.agents[0]?.kwargs)
    expect(combined.job.agents[0]?.model_name).toBe(
      tools.job.agents[0]?.model_name,
    )
    expect(combined.job.agents[0]?.env).toBeUndefined()
    // The source twin of the run, and the proxy with the bench key and only the ctxpipe tools.
    expect(combined.env).toEqual({ ...tools.env, ...ctx.env })
    expect(combined.env.MCP_PROXY_AUTH_HEADER).toBe("x-api-key")
    expect(combined.env.MCP_PROXY_TOOLS).toBe(ctx.env.MCP_PROXY_TOOLS)
    expect(combined.env.SOURCE_TWIN_OUT).toBe("/runs/x/sources/r1")
    expect(combined.env.MCP_PROXY_OUT).toBe("/runs/x/mcp/r1")
    // The production MCP and a hosted server can change: no cache record.
    expect(combined.proxied).toBe(true)
  })

  it("names each route of each twin with its scope and API details, in the same words with and without ctxpipe, and tells the agent to use none", () => {
    const twins = [
      "zulip-v2",
      "flink-v1",
      "gitlab-v1",
      "pytest-dev-v1",
      "openmrs-v1",
    ]
    for (const twin of twins) {
      const result = jobs(twin, ["checkout", "tools", NEUTRAL, "ctx", COMBINED])
      const head = (result.checkout?.preamble ?? "").split("Use only")[0] ?? ""
      const own = (arm: string) =>
        (result[arm]?.preamble ?? "")
          .slice(head.length)
          .split("Use only")[0]
          ?.trim()
      // The prompt of the arm tools stays as it is.
      expect(own("tools")).toContain(": use the GitHub MCP tools")
      expect(own(NEUTRAL)).toBe(
        own("tools")?.replaceAll(": use ", ", available through "),
      )
      // The two arms of the comparison: the same vendor sentence, and the ctxpipe sentence.
      expect(own(COMBINED)).toBe(`${own(NEUTRAL)} ${own("ctx")}`)
      expect(own(COMBINED)).not.toMatch(
        /\buse\b|prefer|instead|first|either|both/i,
      )
    }
  })

  it("gives a twin with a store the GitHub and Atlassian servers of the twin and the ctxpipe MCP", () => {
    const store = mkdtempSync(join(tmpdir(), "orgbench-combined-store-"))
    for (const name of ["github", "jira", "confluence", "mail"])
      mkdirSync(join(store, name))
    write(join(store, "manifest.json"), {})
    const result = jobs("flink-v1", ["tools", "ctx", COMBINED], store)
    const combined = result[COMBINED]
    if (!combined) throw new Error("no combined arm")
    expect(names(combined.job)).toEqual(["github", "atlassian", "ctxpipe"])
    expect(files(combined.job)).toEqual([
      "model-gateway.yaml",
      "egress-sidecar.yaml",
      "mcp-proxy.yaml",
      "store-tools.yaml",
    ])
    expect(combined.job.agents[0]?.extra_allowed_hosts).toEqual([
      "ctxpipe-model-gateway",
      "ctxpipe-mcp-proxy",
      "github-snapshot",
      "lists-snapshot",
      "atlassian-snapshot",
    ])
    expect(combined.env).toEqual({
      ...result.tools?.env,
      ...result.ctx?.env,
    })
    expect(combined.env.STORE_TWIN_STORE).toBe(store)
    // The sources text of each arm of the twin.
    expect(combined.preamble).toContain(
      "available through the Atlassian MCP tools",
    )
    expect(combined.preamble).toContain("in the Linear shape")

    // A store with GitHub only: no Atlassian server, and still ctxpipe.
    const github = mkdtempSync(join(tmpdir(), "orgbench-combined-github-"))
    mkdirSync(join(github, "github"))
    write(join(github, "manifest.json"), {})
    const only = jobs("flink-v1", [COMBINED], github)[COMBINED]
    if (!only) throw new Error("no combined arm")
    expect(names(only.job)).toEqual(["github", "ctxpipe"])
    expect(files(only.job)).toContain("rovo-tools.yaml")
  })

  it("gives each run an id that Harbor and the span query accept, and reads the build of each name", () => {
    const result = JSON.parse(
      python(
        `import run
from analyze import build_of
print(json.dumps({
  "ids": [run.run_id_of("haiku", arm, "task-1", 2) for arm in ("tools+ctx", "tools+ctx:c1", "ctx:kept")],
  "builds": [build_of(arm) for arm in ("tools+ctx", "tools+ctx:kept", "tools+ctx:c2", "ctx", "ctx:kept", "ctx:c1", "ctx:kept-no-tool-search")],
}))`,
      ),
    )
    for (const id of result.ids) expect(id).toMatch(/^[A-Za-z0-9._-]+$/)
    expect(result.ids[0]).toMatch(/^bench-haiku-tools-ctx-task-1-t2-\d+$/)
    expect(result.ids[1]).toMatch(/^bench-haiku-tools-ctx-c1-task-1-t2-\d+$/)
    expect(result.builds).toEqual([
      "kept",
      "kept",
      "c2",
      "kept",
      "kept",
      "c1",
      "kept",
    ])
  })

  it("runs each build in the arm tools+ctx too, and gives each build its turn to run first", () => {
    const result = JSON.parse(
      python(
        `import run
config = json.load(open(run.BENCH / "arms.json"))
builds = {"kept": "origin/main", "c1": "x", "c2": "y"}
arms = run.build_arms(["tools", "tools+ctx"], builds, config, False)
both = run.build_arms(["ctx", "tools", "tools+ctx"], builds, config, True)
print(json.dumps({"arms": arms, "both": both, "turns": [run.interleaved(both, i) for i in range(3)]}))`,
      ),
    )
    expect(result.arms).toEqual([
      "tools",
      "tools+ctx:kept",
      "tools+ctx:c1",
      "tools+ctx:c2",
    ])
    expect(result.both).toEqual([
      "tools",
      "ctx:kept",
      "ctx:c1",
      "ctx:c2",
      "ctx:kept-no-tool-search",
      "tools+ctx:kept",
      "tools+ctx:c1",
      "tools+ctx:c2",
    ])
    // Each family of builds turns on its own places.
    expect(result.turns[1]).toEqual([
      "tools",
      "ctx:c1",
      "ctx:c2",
      "ctx:kept-no-tool-search",
      "ctx:kept",
      "tools+ctx:c1",
      "tools+ctx:c2",
      "tools+ctx:kept",
    ])
    const refused = spawnSync(
      "python3",
      [
        "-c",
        `import json, sys; sys.path.insert(0, sys.argv[1]); import run
config = json.load(open(run.BENCH / "arms.json"))
run.build_arms(["tools", "checkout"], {"kept": "origin/main"}, config, False)`,
        BENCH,
      ],
      { encoding: "utf8" },
    )
    expect(refused.stderr).toMatch(/need the arm ctx or tools\+ctx/)
    // With no build, the arm would read the production MCP: run.py stops first.
    const out = mkdtempSync(join(tmpdir(), "orgbench-combined-run-"))
    const production = spawnSync(
      "python3",
      [join(BENCH, "run.py"), "--out", out, "--arms", `${NEUTRAL},${COMBINED}`],
      { encoding: "utf8" },
    )
    expect(production.status).not.toBe(0)
    expect(production.stderr).toContain(
      "the arm tools+ctx reads a build on the bench stack: give --kept REF",
    )
  })
})

/** One assistant event of a stream-json transcript: one block of message `id`. */
const assistant = (id: string, block: object) => ({
  type: "assistant",
  message: { id, content: [block] },
})
const use = (id: string, name: string, input: object = {}) => ({
  type: "tool_use",
  id,
  name,
  input,
})
const answer = (id: string, content: string | object[], error = false) => ({
  type: "user",
  message: {
    content: [
      { type: "tool_result", tool_use_id: id, is_error: error, content },
    ],
  },
})

/** The trial of a run `r1` in `out`: its transcript, its reward, the counts of its proxy and its source twin, and the span files. */
function combinedTrial(
  out: string,
  events: object[],
  { proxy = { statuses: { "200": 4 }, toolCallsAnswered: 2 }, spans = 1 } = {},
) {
  const trial = join(out, "jobs", "r1", "trial")
  write(
    join(trial, "agent", "claude-code.txt"),
    [...events, { type: "result", subtype: "success", num_turns: 6, usage: {} }]
      .map((e) => JSON.stringify(e))
      .join("\n"),
  )
  write(join(trial, "verifier", "reward.txt"), "0.5")
  write(join(out, "gateway", "r1", "spend.json"), {
    usd: 0.02,
    requests: 4,
    generations: [],
  })
  write(join(out, "mcp", "r1", "calls.json"), proxy)
  write(join(out, "sources", "r1", "calls.json"), {
    github: { "search/issues": 1 },
    zulip: { messages: 2 },
    mail: { "stats.lua": 1 },
    statuses: { "200": 4 },
  })
  const span = {
    traceId: "t1",
    name: "mcp.tool search_knowledge",
    attributes: [
      {
        key: "ctxpipe.mcp.conversation.id",
        value: { stringValue: "r1" },
      },
      { key: "ctxpipe.mcp.tool", value: { stringValue: "search_knowledge" } },
    ],
  }
  write(
    join(out, "otel", "traces.jsonl"),
    `${JSON.stringify({
      resourceSpans: [
        { scopeSpans: [{ spans: Array.from({ length: spans }, () => span) }] },
      ],
    })}\n`,
  )
}

function recordCombined(out: string) {
  return JSON.parse(
    python(
      `import record
from pathlib import Path
# The recorder waits up to five minutes for a missing span: a clock that jumps.
record.time = type("Clock", (), {"now": 0, "time": lambda self: setattr(self, "now", self.now + 100) or self.now, "sleep": lambda self, s: None})()
record.STACK_TELEMETRY = Path(sys.argv[2]) / "otel"
run = record.record_run(out=Path(sys.argv[2]), run_id="r1", model="haiku", arm="tools+ctx:kept", task="${TASK}", trial=1, attempt=1, repos=8, cap_usd=1, mcp=True, started=0, ended=1, telemetry_env="local-bench-kept", task_dir=Path(sys.argv[3]), snapshot={}, sources=True, servers=["github", "ctxpipe"])
print(json.dumps(run))`,
      out,
      join(BENCH, "../tasks", "zulip-v2", TASK),
    ),
  )
}

const init = (servers: object[], tools: string[]) => ({
  type: "system",
  subtype: "init",
  tools: ["Bash", "Read", "ToolSearch", ...tools],
  mcp_servers: servers,
})

/** A run that first loads a ctxpipe and a GitHub tool, then uses GitHub and Zulip in parallel, then ctxpipe. */
const chooser = [
  init(
    [
      { name: "github", status: "pending" },
      { name: "ctxpipe", status: "connected" },
    ],
    ["mcp__ctxpipe__search_knowledge", "mcp__ctxpipe__read_file"],
  ),
  assistant(
    "m1",
    use("s1", "ToolSearch", {
      query: "select:mcp__ctxpipe__search_knowledge,mcp__github__search_issues",
    }),
  ),
  answer("s1", [
    { type: "tool_reference", tool_name: "mcp__ctxpipe__search_knowledge" },
    { type: "tool_reference", tool_name: "mcp__github__search_issues" },
  ]),
  assistant("m2", { type: "text", text: "I search the tracker and the chat." }),
  assistant(
    "m2",
    use("g1", "mcp__github__search_issues", { query: "repo:zulip/zulip x" }),
  ),
  assistant(
    "m2",
    use("b1", "Bash", {
      command: "curl -s 'http://zulip-snapshot/api/v1/messages?anchor=newest'",
    }),
  ),
  answer("g1", [{ type: "text", text: '{"items": []}' }]),
  answer("b1", '{"messages": []}'),
  assistant("m3", use("c1", "mcp__ctxpipe__search_knowledge", { query: 7 })),
  assistant(
    "m3",
    use("c2", "mcp__ctxpipe__read_file", { ref: "github/issues/x.md" }),
  ),
  answer("c1", "MCP error -32602: Invalid arguments", true),
  answer("c2", '{"content": "text"}'),
  assistant("m4", use("g2", "mcp__github__issue_read", { owner: "zulip" })),
  answer("g2", "MCP error -32602: Invalid arguments for tool issue_read", true),
  // A late block of message m2: it stays in the first source message.
  assistant(
    "m2",
    use("b2", "Bash", {
      command: "curl -s 'http://lists-snapshot/api/stats.lua?q=cache'",
    }),
  ),
  answer("b2", '{"emails": []}'),
]

describe("the record of a run of the arm tools+ctx", () => {
  it("counts the calls, the errors and the spans of each server apart, and records the choice of the agent", () => {
    const out = mkdtempSync(join(tmpdir(), "orgbench-combined-record-"))
    combinedTrial(out, chooser)
    const run = recordCombined(out)
    expect(run).toMatchObject({
      valid: true,
      errorClass: null,
      score: 0.5,
      mcpCalls: 4,
      providers: {
        ctxpipe: {
          calls: 2,
          errors: { schema: 1 },
          argErrors: 1,
          ownServiceErrors: 0,
        },
        github: {
          calls: 2,
          errors: { schema: 1 },
          argErrors: 1,
          ownServiceErrors: 0,
        },
        zulip: { calls: 2 },
        mail: { calls: 1 },
      },
      choice: {
        servers: { github: "late", ctxpipe: "connected" },
        selected: { ctxpipe: 1, github: 1 },
        firstSelection: { response: 1, providers: ["ctxpipe", "github"] },
        firstUse: { response: 2, providers: ["github", "mail", "zulip"] },
        firstCtxpipeUse: 3,
      },
    })
  })

  it("expects a span for each answered ctxpipe call, and no span for a GitHub call", () => {
    const out = mkdtempSync(join(tmpdir(), "orgbench-combined-record-"))
    // Two answered ctxpipe calls, one with bad arguments (no span): one span is due.
    combinedTrial(out, chooser, { spans: 0 })
    const run = recordCombined(out)
    expect(run.valid).toBe(false)
    expect(run.invalidReasons).toEqual([
      "0 tool spans for 1 answered calls with valid arguments",
    ])
  })

  it("keeps a run with only vendor calls as a valid run with no ctxpipe call", () => {
    const out = mkdtempSync(join(tmpdir(), "orgbench-combined-record-"))
    combinedTrial(out, chooser.slice(0, 8).concat(chooser.slice(12)), {
      // initialize and tools/list of Claude Code: the server answered.
      proxy: { statuses: { "200": 2 }, toolCallsAnswered: 0 },
      spans: 0,
    })
    const run = recordCombined(out)
    expect(run).toMatchObject({
      valid: true,
      errorClass: null,
      invalidReasons: [],
      providers: { ctxpipe: { calls: 0 }, github: { calls: 2 } },
      choice: {
        servers: { github: "late", ctxpipe: "connected" },
        firstCtxpipeUse: null,
      },
    })
  })

  it("marks a run invalid only when a server failed or was absent and never showed", () => {
    const cases = [
      // GitHub failed at the start and was never seen.
      {
        github: "failed",
        ctxpipe: "connected",
        statuses: { "200": 3 },
        answered: 1,
        calls: 1,
      },
      // ctxpipe failed at the start: a 2xx of the proxy to `initialize` is no tool call.
      {
        github: "connected",
        ctxpipe: "failed",
        statuses: { "200": 2 },
        answered: 0,
        calls: 0,
      },
      // GitHub was pending and never called: not seen, and still valid.
      {
        github: "pending",
        ctxpipe: "connected",
        statuses: { "200": 3 },
        answered: 1,
        calls: 1,
      },
    ]
    const runs = cases.map((c) => {
      const out = mkdtempSync(join(tmpdir(), "orgbench-combined-record-"))
      combinedTrial(
        out,
        [
          init(
            [
              { name: "github", status: c.github },
              { name: "ctxpipe", status: c.ctxpipe },
            ],
            [],
          ),
          ...(c.calls
            ? [
                assistant("m1", use("c1", "mcp__ctxpipe__search_knowledge")),
                answer("c1", '{"hits": []}'),
              ]
            : []),
        ],
        {
          proxy: { statuses: c.statuses, toolCallsAnswered: c.answered },
          spans: c.answered,
        },
      )
      return recordCombined(out)
    })
    expect(
      runs.map((r) => [r.choice.servers, r.valid, r.invalidReasons]),
    ).toEqual([
      [
        { github: "missing", ctxpipe: "connected" },
        false,
        ["the MCP server github of the arm was not available (failed)"],
      ],
      [
        { github: "connected", ctxpipe: "missing" },
        false,
        ["the MCP server ctxpipe of the arm was not available (failed)"],
      ],
      [{ github: "unconfirmed", ctxpipe: "connected" }, true, []],
    ])
  })
})

describe("the report of the arm tools+ctx", () => {
  it("reports the paired gain over the arm tools, the adoption of ctxpipe and the keep rule of each candidate", () => {
    const dir = mkdtempSync(join(tmpdir(), "orgbench-combined-report-"))
    const tasks = join(dir, "tasks")
    const ids = Array.from({ length: 12 }, (_, i) => `task-${i}`)
    // The first three tasks are T12, the tasks of the harm guard.
    for (const [i, id] of ids.entries())
      write(
        join(tasks, id, "task.toml"),
        `[metadata]\nfamily = "${i < 3 ? "T12" : "T5"}"\n`,
      )
    const build = (ref: string, sha: string) => ({
      ref,
      sha,
      mcpUrl: "http://host.docker.internal:3670/mcp",
      telemetryEnv: "local-bench-x",
    })
    write(join(dir, "invocation.json"), {
      twin: "zulip-v2",
      tasksDir: tasks,
      tier: "dev",
      aggregateOnly: false,
      mcpUrl: "http://host.docker.internal:3670/mcp",
      builds: {
        kept: build("origin/main", "a".repeat(40)),
        c1: build("more-ctxpipe", "b".repeat(40)),
      },
    })
    // tools and tools-neutral: 0.4. tools+ctx:kept: 0.6, ctxpipe on even tasks, GitHub only
    // on odd tasks (a vendor-only run), and no source call on task-11.
    // tools+ctx:c1: the same score, ctxpipe on each task.
    const record = (arm: string, task: string, i: number) => {
      const ctxpipe =
        arm === "tools+ctx:c1" || (arm !== "tools" && i % 2 === 0) ? 2 : 0
      const baseline = arm === "tools" || arm === NEUTRAL
      const github = baseline || (i % 2 === 1 && i !== 11) ? 3 : 0
      const score = baseline ? 0.4 : i === 11 ? 0 : 0.6
      return JSON.stringify({
        runId: `${arm}-${task}`,
        model: "haiku",
        arm,
        task,
        trial: 1,
        repos: 8,
        score,
        valid: true,
        errorClass: null,
        toolCalls: {},
        mcpCalls: ctxpipe + github,
        argErrors: github ? 1 : 0,
        goldCount: 2,
        goldOpened: ["a"],
        goldListed: ["a"],
        searches: [],
        emptyResults: 0,
        linkedOpened: 0,
        followLinksCalls: 0,
        toolSearchCalls: 0,
        inputErrors: 0,
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        gatewayCostUsd: baseline ? 0.1 : 0.15,
        runCapUsd: 0.3,
        server: {},
        sources: { github: {}, zulip: {} },
        wallSeconds: 1,
        agentSeconds: 1,
        turns: 5,
        ...(baseline
          ? {}
          : {
              providers: {
                ctxpipe: {
                  calls: ctxpipe,
                  errors: {},
                  argErrors: 0,
                  ownServiceErrors: 0,
                },
                github: {
                  calls: github,
                  errors: github ? { schema: 1 } : {},
                  argErrors: github ? 1 : 0,
                  ownServiceErrors: 0,
                },
              },
              choice: {
                servers: { github: "connected", ctxpipe: "connected" },
                selected: { ctxpipe: 1, github: 1 },
                firstSelection: null,
                firstUse: ctxpipe
                  ? { response: 1, providers: ["ctxpipe"] }
                  : github
                    ? { response: 1, providers: ["github"] }
                    : null,
                firstCtxpipeUse: ctxpipe ? 1 : null,
              },
            }),
      })
    }
    write(
      join(dir, "runs.jsonl"),
      ["tools", NEUTRAL, "tools+ctx:kept", "tools+ctx:c1"]
        .flatMap((arm) => ids.map((task, i) => record(arm, task, i)))
        .join("\n"),
    )
    python(
      "import analyze; from pathlib import Path; analyze.write_report(Path(sys.argv[2]))",
      dir,
    )
    const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"))
    const group = report.groups[0]
    const kept = group.arms["tools+ctx:kept"]
    // The incremental gain of ctxpipe over the tools of a team, paired by
    // task against the same words for the tools, never the arm tools.
    expect(group.pairedTools["tools+ctx:kept"]).toBeUndefined()
    expect(group.incremental["tools+ctx:kept"]).toMatchObject({
      baseline: NEUTRAL,
      score: {
        tasks: 12,
        delta: 0.15,
        strata: { family: { T5: { tasks: 9 } } },
      },
      costUsd: { tasks: 12, delta: 0.05 },
    })
    // ctxpipe counts apart from the vendor tools.
    expect(kept.mcp).toMatchObject({
      calls: 12,
      tasksWithZeroMcpCalls: 6,
      argErrors: 0,
      argErrorRate: 0,
    })
    expect(kept.choice).toEqual({
      runs: 12,
      ctxpipeRuns: 6,
      ctxpipeAdoption: 0.5,
      selectedNotUsed: 6,
      vendorOnlyRuns: 5,
      vendorOnlyPasses: 0,
      noSourceRuns: 1,
      firstCtxpipeUse: 1,
      firstSelection: { none: 12 },
      firstUse: { ctxpipe: 6, github: 5, none: 1 },
      servers: { ctxpipe: { connected: 12 }, github: { connected: 12 } },
      providers: {
        ctxpipe: {
          calls: 12,
          argErrors: 0,
          argErrorRate: 0,
          ownServiceErrors: 0,
        },
        github: {
          calls: 15,
          argErrors: 5,
          argErrorRate: 0.3333,
          ownServiceErrors: 0,
        },
      },
    })
    // A vendor-only run is no "tool not used"; a run with no source call is.
    expect(kept.failureClasses).toEqual({
      "reasoning with gold opened": 11,
      "tool not used": 1,
    })
    // The keep rule of each candidate against the kept build of its own arm.
    const rows = group.combinedGeneration.rows
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      arm: "tools+ctx:c1",
      ref: "more-ctxpipe",
      verdict: "keep",
      adoption: 1,
      argErrorRate: 0,
    })
    expect(group.generation).toBeUndefined()
    const markdown = readFileSync(join(dir, "report.md"), "utf8")
    expect(markdown).toContain(
      "**tools+ctx:kept − tools-neutral:** mean delta 0.15",
    )
    expect(markdown).toContain(
      "**tools+ctx:kept choice:** ctxpipe used in 6 of 12 runs (adoption 0.5,",
    )
    expect(markdown).toContain(
      "**Generation: each candidate against tools+ctx:kept**",
    )
    expect(markdown).toContain("--arms tools-neutral,tools+ctx")

    // A tier with aggregates only gives no task and no stratum.
    const invocation = JSON.parse(
      readFileSync(join(dir, "invocation.json"), "utf8"),
    )
    write(join(dir, "invocation.json"), { ...invocation, aggregateOnly: true })
    const aggregate = JSON.parse(
      python(
        "import analyze; from pathlib import Path; print(json.dumps(analyze.analyze(Path(sys.argv[2]), 1.0)['groups'][0]['incremental']))",
        dir,
      ),
    )
    const parts: Record<string, Record<string, object>> = aggregate
    for (const part of Object.values(parts["tools+ctx:kept"] ?? {}).slice(1))
      expect(Object.keys(part).sort()).toEqual([
        "ci95",
        "delta",
        "smallestEffect",
        "tasks",
      ])
  })

  it("rates the ctxpipe argument errors of the arm tools+ctx over its calls, so a trial with no ctxpipe call is no gain", () => {
    const result = JSON.parse(
      python(
        `import analyze
rules = json.load(open(analyze.Path(analyze.__file__).parent / "tiers.json"))["keep"]
meta = {f"t{i}": {"family": "T12" if i < 3 else "T5"} for i in range(12)}
def run(task, trial, calls, errors):
    return {"task": task, "trial": trial, "score": 0.5, "gatewayCostUsd": 0.1, "runCapUsd": 1, "server": {}, "mcpCalls": calls + 1, "argErrors": errors, "providers": {"ctxpipe": {"calls": calls, "argErrors": errors}}}
kept = [run(t, n, 2, 1) for t in meta for n in (1, 2)]
# The same rate in its first trial, and only vendor calls in its second.
partial = [run(t, 1, 2, 1) for t in meta] + [run(t, 2, 0, 0) for t in meta]
none = [run(t, n, 0, 0) for t in meta for n in (1, 2)]
print(json.dumps({name: analyze.keep_rule(runs, kept, meta, rules, False, "tools+ctx") for name, runs in (("partial", partial), ("none", none))}))`,
      ),
    )
    expect(result.partial.process[0]).toMatchObject({
      metric: "argErrorRate",
      tasks: 12,
      gain: 0,
      win: false,
    })
    expect(result.none.process[0]).toMatchObject({ tasks: 0, win: false })
    for (const rule of [result.partial, result.none])
      expect(rule.verdict).not.toBe("keep")
  })
})
