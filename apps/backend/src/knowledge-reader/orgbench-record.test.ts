import { execFileSync } from "node:child_process"
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

/*
 * The recorder of OrgBench (`evals/bench/record.py`), run with python3. The
 * agent container can write the verifier folder of its trial, so the host
 * reads a JSON file of that folder never through a link.
 */

const BENCH = new URL("../../evals/bench/", import.meta.url).pathname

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
