import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, expect, it } from "vitest"

import {
  ownTestContainers,
  removeOrphanTestContainers,
  testLabels,
} from "../../../scripts/ci/test-containers.mjs"
import { twinFrontmatter } from "../runner/twin-frontmatter.ts"

/*
 * The start of the source tools of a trial of the arm `tools`
 * (`runner/source-tools.yaml`), with the real images. Harbor 0.27 starts a
 * trial with `docker compose up --detach --wait`, and starts Claude Code when
 * that command returns. Claude Code connects to each MCP server one time. The
 * GitHub MCP server asks the twin for the token scopes (GET /api/v3/) before
 * it answers, and the twin answers only after it loads the corpus. Thus the
 * corpus of this test has many issues, so that its load takes some seconds.
 */

const BENCH = new URL("../runner/", import.meta.url).pathname
const PROJECT = `orgbench-source-tools-${process.pid}`

const issue = (number: number, title: string, body: string) => `---
source: github
type: issue
id: ${number}
number: ${number}
repository: acme/server
url: https://github.com/acme/server/issues/${number}
title: ${title}
state: open
author: person-0012
authorType: human
labels: []
assignees: []
createdAt: 2026-03-01T10:00:00Z
updatedAt: 2026-03-01T10:00:00Z
---

# ${title}

${body}
`

// Under the home folder: Colima shares only that folder with Docker.
let base: string
let env: NodeJS.ProcessEnv

const compose = (...args: string[]) =>
  execFileSync(
    "docker",
    [
      "compose",
      "-p",
      PROJECT,
      "-f",
      join(BENCH, "source-tools.yaml"),
      "-f",
      join(base, "labels.json"),
      ...args,
    ],
    { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] },
  )

beforeAll(() => {
  removeOrphanTestContainers()
  ownTestContainers()
  mkdirSync(join(homedir(), ".cache"), { recursive: true })
  base = mkdtempSync(join(homedir(), ".cache", "orgbench-source-tools-"))
  const issues = join(base, "corpus", "github", "issues", "acme", "server")
  mkdirSync(issues, { recursive: true })
  mkdirSync(join(base, "corpus", "chat"))
  mkdirSync(join(base, "out"))
  writeFileSync(
    join(issues, "7.md"),
    issue(
      7,
      "Preview cache ignores the content type",
      "The preview cache keys on the URL only.",
    ),
  )
  const filler = "Unrelated words of a long issue body. ".repeat(40)
  for (let n = 1000; n < 11_000; n++)
    writeFileSync(join(issues, `${n}.md`), issue(n, `Filler ${n}`, filler))
  writeFileSync(
    join(base, "corpus", "frontmatter.json"),
    JSON.stringify(twinFrontmatter(join(base, "corpus"))),
  )
  // The label of the test run (scripts/ci/test-containers.mjs), so that a
  // later run removes the containers of a run that was killed.
  const labels = { labels: testLabels() }
  writeFileSync(
    join(base, "labels.json"),
    JSON.stringify({
      services: { "ctxpipe-source-twin": labels, "ctxpipe-github-mcp": labels },
    }),
  )
  env = {
    ...process.env,
    SOURCE_TWIN_SCRIPT: join(BENCH, "source_twin.py"),
    SOURCE_TWIN_GITHUB: join(base, "corpus", "github"),
    SOURCE_TWIN_CHAT: join(base, "corpus", "chat"),
    SOURCE_TWIN_FRONTMATTER: join(base, "corpus", "frontmatter.json"),
    SOURCE_TWIN_OUT: join(base, "out"),
  }
}, 300_000)

afterAll(() => {
  if (env) compose("down", "--volumes", "--remove-orphans")
  if (base) rmSync(base, { recursive: true, force: true })
}, 120_000)

it("serves the GitHub MCP server on the loaded twin when `up --wait` returns", () => {
  compose("up", "--detach", "--wait")
  // The first connection of Claude Code, from the network of the trial,
  // with a short timeout and no second attempt; then a tool call.
  const probe = `
import json, urllib.request
def post(body, sid=None):
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream", "Authorization": "Bearer ghp_orgbench-snapshot", **({"Mcp-Session-Id": sid} if sid else {})}
    with urllib.request.urlopen(urllib.request.Request("http://github-snapshot:8082/", json.dumps(body).encode(), headers), timeout=2) as response:
        return response.headers.get("Mcp-Session-Id"), [json.loads(line[5:]) for line in response.read().decode().splitlines() if line.startswith("data:")]
sid, init = post({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "probe", "version": "0"}}})
post({"jsonrpc": "2.0", "method": "notifications/initialized"}, sid)
_, call = post({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "search_issues", "arguments": {"query": "repo:acme/server preview cache"}}}, sid)
print(json.dumps({"server": init[0]["result"]["serverInfo"]["name"], "search": call[0]["result"]["content"][0]["text"]}))
`
  const answer = JSON.parse(
    compose("exec", "-T", "ctxpipe-source-twin", "python", "-c", probe),
  )
  expect(answer.server).toBe("github-mcp-server")
  expect(
    JSON.parse(answer.search).items.map(
      (item: { html_url: string }) => item.html_url,
    ),
  ).toEqual(["https://github.com/acme/server/issues/7"])
  // The healthcheck is no request of the agent: each counted request is a
  // GitHub request of the MCP server.
  const calls = JSON.parse(
    readFileSync(join(base, "out", "calls.json"), "utf8"),
  )
  expect(calls.requests).toBe(
    Object.values(calls.github as Record<string, number>).reduce(
      (sum, n) => sum + n,
      0,
    ),
  )
}, 300_000)
