import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

/*
 * The recorder of OrgBench (`runner/record.py`), run with python3. The
 * agent container can write the verifier folder of its trial, so the host
 * reads a JSON file of that folder never through a link.
 */

const BENCH = new URL("../runner/", import.meta.url).pathname

const readTrialJson = (path: string) =>
  JSON.parse(
    execFileSync(
      "python3",
      [
        "-c",
        "import json, sys; sys.path.insert(0, sys.argv[1]); import record; print(json.dumps(record.read_trial_json(sys.argv[2])))",
        BENCH,
        path,
      ],
      { encoding: "utf8" },
    ),
  )

describe("the recorder", () => {
  it("reads facts.json of a trial, and nothing through a link or a FIFO", () => {
    const dir = mkdtempSync(join(tmpdir(), "orgbench-record-"))
    writeFileSync(
      join(dir, "facts.json"),
      JSON.stringify({ needsPanel: true, answer: "It is so." }),
    )
    writeFileSync(join(dir, "host.json"), JSON.stringify({ secret: "host" }))
    symlinkSync(join(dir, "host.json"), join(dir, "linked.json"))
    // A FIFO would block a read: the recorder skips it.
    execFileSync("mkfifo", [join(dir, "fifo.json")])

    expect(readTrialJson(join(dir, "facts.json"))).toEqual({
      needsPanel: true,
      answer: "It is so.",
    })
    expect(readTrialJson(join(dir, "linked.json"))).toEqual({})
    expect(readTrialJson(join(dir, "missing.json"))).toEqual({})
    expect(readTrialJson(join(dir, "fifo.json"))).toEqual({})
  })
})

/** Python code with the runner on its path; its last line prints JSON. */
const python = (code: string, env: Record<string, string>, ...args: string[]) =>
  spawnSync(
    "python3",
    [
      "-c",
      `import json, sys; sys.path.insert(0, sys.argv[1]); import record, run\n${code}`,
      BENCH,
      ...args,
    ],
    { encoding: "utf8", env: { PATH: process.env.PATH, ...env } },
  )

describe("a run that fails before its first model call", () => {
  it("is not valid and costs nothing, and a run with a gateway total keeps its cost", () => {
    const out = mkdtempSync(join(tmpdir(), "orgbench-infra-"))
    mkdirSync(join(out, "gateway", "r1"), { recursive: true })
    mkdirSync(join(out, "gateway", "r2"), { recursive: true })
    writeFileSync(
      join(out, "gateway", "r2", "spend.json"),
      JSON.stringify({ usd: 0.2, requests: 3 }),
    )
    const done = python(
      `from pathlib import Path
out = Path(sys.argv[2])
runs = [record.record_run(out=out, run_id=r, model="sonnet", arm="tools", task="t", trial=1, attempt=1, repos=1, cap_usd=1, mcp=False, started=0, ended=1, telemetry_env="x", task_dir=out, snapshot={}) for r in ("r1", "r2")]
print(json.dumps([[r["errorClass"], r["valid"], r["invalidReasons"], record.run_cost(r)] for r in runs]))`,
      {},
      out,
    )
    expect(done.stderr).toBe("")
    expect(JSON.parse(done.stdout)).toEqual([
      ["infra", false, [], 0],
      ["infra", false, [], 0.2],
    ])
  })
})

describe("the environment of Harbor", () => {
  it("keeps the folder of the Docker plugins, and the preflight runs `docker compose` in that environment", () => {
    // A stand-in of the Docker CLI, which finds its Compose plugin only in DOCKER_CONFIG.
    const bin = mkdtempSync(join(tmpdir(), "orgbench-docker-"))
    writeFileSync(
      join(bin, "docker"),
      '#!/bin/sh\n[ "$DOCKER_CONFIG" = /plugins ] || { echo "unknown command: docker compose" >&2; exit 1; }\n',
    )
    chmodSync(join(bin, "docker"), 0o755)
    const check = (env: Record<string, string>) =>
      python("run.check_compose()", {
        ...env,
        PATH: `${bin}:${process.env.PATH}`,
      })
    expect(check({ DOCKER_CONFIG: "/plugins" }).status).toBe(0)
    const stopped = check({})
    expect(stopped.status).toBe(1)
    expect(stopped.stderr).toMatch(
      /docker compose version` does not work \(unknown command: docker compose\).*set DOCKER_CONFIG/,
    )
  })

  it("gives the gateway a direct Anthropic key, and refuses the two kinds of key at a time", () => {
    const code = `from pathlib import Path
from types import SimpleNamespace
env = run.harbor_env(SimpleNamespace(out=Path("/runs/x")), {}, {}, {"mcp": False}, {"id": "anthropic/claude-sonnet-5-5", "pricesUsdPerMTok": {}, "runCapUsd": 1}, "r1", None)
print(json.dumps([{k: v for k, v in env.items() if "KEY" in k or "TOKEN" in k or k in ("MODEL_GATEWAY_UPSTREAM", "MODEL_GATEWAY_AUTH_HEADER", "MODEL_GATEWAY_MODEL")}, record.panel_problem()]))`
    const direct = { ANTHROPIC_API_KEY: "direct-key" }
    expect(JSON.parse(python(code, direct).stdout)).toEqual([
      {
        ANTHROPIC_AUTH_TOKEN: "model-gateway",
        MODEL_GATEWAY_UPSTREAM: "https://api.anthropic.com",
        MODEL_GATEWAY_KEY: "direct-key",
        MODEL_GATEWAY_AUTH_HEADER: "x-api-key",
        MODEL_GATEWAY_MODEL: "claude-sonnet-5-5",
      },
      expect.stringContaining("OPENROUTER_API_KEY"),
    ])
    const both = python(code, { ...direct, ANTHROPIC_AUTH_TOKEN: "model-key" })
    expect(both.status).toBe(1)
    expect(both.stderr).toMatch(/not both/)
  })
})

const serverRefusal = (proxy: object, mcpCalls: number) =>
  JSON.parse(
    execFileSync(
      "python3",
      [
        "-c",
        "import json, sys; sys.path.insert(0, sys.argv[1]); import record; print(json.dumps(record.server_refusal(json.loads(sys.argv[2]), int(sys.argv[3]))))",
        BENCH,
        JSON.stringify(proxy),
        String(mcpCalls),
      ],
      { encoding: "utf8" },
    ),
  )

describe("a run that the MCP server refused", () => {
  const session = { "200": 7, "202": 1, "405": 1 }

  it("is refused when the server answered 401, 403 or 429: the bench key, not the product", () => {
    // The key hit its rate limit before the session started: no tool.
    expect(
      serverRefusal({ statuses: { "429": 2 }, connectionErrors: 0 }, 0),
    ).toBe(
      "the MCP server refused 2 requests (HTTP 429: 2), so the bench key is rate limited or not accepted; the agent made 0 MCP calls",
    )
    // The key hit its rate limit during the run.
    expect(serverRefusal({ statuses: { ...session, "429": 8 } }, 11)).toMatch(
      /^the MCP server refused 8 requests \(HTTP 429: 8\)/,
    )
    expect(serverRefusal({ statuses: { "401": 1, "403": 2 } }, 0)).toMatch(
      /^the MCP server refused 3 requests \(HTTP 401: 1, HTTP 403: 2\)/,
    )
  })

  it("is refused when the proxy could not reach the server and the agent made no MCP call", () => {
    expect(
      serverRefusal({ statuses: {}, connectionErrors: 2, timeouts: 1 }, 0),
    ).toBe(
      "the MCP proxy could not reach the MCP server (2 connection errors, 1 timeouts), so the agent made no MCP call",
    )
  })

  it("is not refused for an error of the product, or for an agent that did not call a tool", () => {
    // A 5xx inside a tool call is an own-service error of the build.
    expect(serverRefusal({ statuses: { ...session, "500": 1 } }, 5)).toBe(null)
    // A server that fails the session with a 5xx is the build too.
    expect(serverRefusal({ statuses: { "500": 2 } }, 0)).toBe(null)
    // The session started, and the agent chose no tool.
    expect(serverRefusal({ statuses: { "200": 3, "202": 1 } }, 0)).toBe(null)
    // A timeout after the session started is an own-service error.
    expect(
      serverRefusal({ statuses: session, timeouts: 1, connectionErrors: 0 }, 0),
    ).toBe(null)
  })
})
