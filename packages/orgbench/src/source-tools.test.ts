import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"

import { expect, it, onTestFinished } from "vitest"

import {
  ownTestContainers,
  removeOrphanTestContainers,
  testLabels,
} from "../../../scripts/ci/test-containers.mjs"
import { twinFrontmatter } from "../runner/twin-frontmatter.ts"

/*
 * The start of the source tools of a trial of the arm `tools`
 * (`runner/source-tools.yaml`, and `runner/store-tools.yaml` for a twin with a
 * store), with the real images. Harbor 0.27 starts a
 * trial with `docker compose up --detach --wait`, and starts Claude Code when
 * that command returns. Claude Code connects to each MCP server one time. The
 * GitHub MCP server asks the twin for the token scopes (GET /api/v3/) before
 * it answers, and the twin answers only after it loads the corpus. Thus the
 * corpus of this test has many issues, so that its load takes some seconds.
 */

const BENCH = new URL("../runner/", import.meta.url).pathname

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

const filler = "Unrelated words of a long issue body. ".repeat(40)

function testFolder() {
  removeOrphanTestContainers()
  ownTestContainers()
  // Under the home folder: Colima shares only that folder with Docker.
  mkdirSync(join(homedir(), ".cache"), { recursive: true })
  const base = mkdtempSync(join(homedir(), ".cache", "orgbench-source-tools-"))
  onTestFinished(() => rmSync(base, { recursive: true, force: true }))
  mkdirSync(join(base, "out"))
  return base
}

/** Starts the services of `file` as Harbor does, and gives the compose command. */
function up(
  base: string,
  file: string,
  services: string[],
  settings: Record<string, string>,
) {
  // The label of the test run (scripts/ci/test-containers.mjs), so that a
  // later run removes the containers of a run that was killed.
  const labels = { labels: testLabels() }
  writeFileSync(
    join(base, "labels.json"),
    JSON.stringify({
      services: Object.fromEntries(services.map((name) => [name, labels])),
    }),
  )
  const env = {
    ...process.env,
    SOURCE_TWIN_SCRIPT: join(BENCH, "source_twin.py"),
    SOURCE_TWIN_OUT: join(base, "out"),
    ...settings,
  }
  const compose = (...args: string[]) =>
    execFileSync(
      "docker",
      [
        "compose",
        "-p",
        basename(base).toLowerCase(),
        "-f",
        join(BENCH, file),
        "-f",
        join(base, "labels.json"),
        ...args,
      ],
      { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] },
    )
  onTestFinished(() => {
    compose("down", "--volumes", "--remove-orphans")
  })
  compose("up", "--detach", "--wait")
  return compose
}

/**
 * The first connection of Claude Code to an MCP server, from the network of the
 * trial, with a short timeout and no second attempt; then one request.
 */
const probe = (url: string, method: string, params: object) => `
import json, urllib.request
def post(body, sid=None):
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream", "Authorization": "Bearer ghp_orgbench-snapshot", **({"Mcp-Session-Id": sid} if sid else {})}
    with urllib.request.urlopen(urllib.request.Request("${url}", json.dumps(body).encode(), headers), timeout=2) as response:
        return response.headers.get("Mcp-Session-Id"), [json.loads(line[5:]) for line in response.read().decode().splitlines() if line.startswith("data:")]
sid, init = post({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "probe", "version": "0"}}})
post({"jsonrpc": "2.0", "method": "notifications/initialized"}, sid)
_, answer = post({"jsonrpc": "2.0", "id": 2, "method": "${method}", "params": json.loads('${JSON.stringify(params)}')}, sid)
print(json.dumps({"server": init[0]["result"]["serverInfo"]["name"], "result": answer[0]["result"]}))
`

const searchIssues = probe("http://github-snapshot:8082/", "tools/call", {
  name: "search_issues",
  arguments: { query: "repo:acme/server preview cache" },
})

const foundUrls = (answer: { result: { content: { text: string }[] } }) =>
  JSON.parse(answer.result.content[0]?.text ?? "").items.map(
    (item: { html_url: string }) => item.html_url,
  )

it("serves the GitHub MCP server on the loaded twin when `up --wait` returns", () => {
  const base = testFolder()
  const issues = join(base, "corpus", "github", "issues", "acme", "server")
  mkdirSync(issues, { recursive: true })
  mkdirSync(join(base, "corpus", "chat"))
  writeFileSync(
    join(issues, "7.md"),
    issue(
      7,
      "Preview cache ignores the content type",
      "The preview cache keys on the URL only.",
    ),
  )
  for (let n = 1000; n < 11_000; n++)
    writeFileSync(join(issues, `${n}.md`), issue(n, `Filler ${n}`, filler))
  writeFileSync(
    join(base, "corpus", "frontmatter.json"),
    JSON.stringify(twinFrontmatter(join(base, "corpus"))),
  )
  const compose = up(
    base,
    "source-tools.yaml",
    ["ctxpipe-source-twin", "ctxpipe-github-mcp"],
    {
      SOURCE_TWIN_GITHUB: join(base, "corpus", "github"),
      SOURCE_TWIN_CHAT: join(base, "corpus", "chat"),
      SOURCE_TWIN_FRONTMATTER: join(base, "corpus", "frontmatter.json"),
    },
  )
  const answer = JSON.parse(
    compose("exec", "-T", "ctxpipe-source-twin", "python", "-c", searchIssues),
  )
  expect(answer.server).toBe("github-mcp-server")
  expect(foundUrls(answer)).toEqual(["https://github.com/acme/server/issues/7"])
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

it("serves the GitHub and Atlassian MCP servers on the loaded store when `up --wait` returns", () => {
  const base = testFolder()
  const store = join(base, "store")
  const issues = join(store, "github", "acme", "server")
  const spaces = join(store, "confluence", "spaces")
  mkdirSync(issues, { recursive: true })
  mkdirSync(spaces, { recursive: true })
  writeFileSync(
    join(store, "manifest.json"),
    JSON.stringify({ snapshotT: "2026-03-02T00:00:00Z", sites: {} }),
  )
  writeFileSync(
    join(spaces, "ENG.json"),
    JSON.stringify({ key: "ENG", name: "Engineering" }),
  )
  const record = (number: number, title: string, body: string) =>
    writeFileSync(
      join(issues, `${number}.json`),
      JSON.stringify({
        issue: {
          id: number,
          number,
          html_url: `https://github.com/acme/server/issues/${number}`,
          title,
          body,
          state: "open",
          created_at: "2026-03-01T10:00:00Z",
          updated_at: "2026-03-01T10:00:00Z",
        },
        pull: null,
      }),
    )
  record(
    7,
    "Preview cache ignores the content type",
    "The preview cache keys on the URL only.",
  )
  for (let n = 1000; n < 11_000; n++) record(n, `Filler ${n}`, filler)
  const compose = up(
    base,
    "store-tools.yaml",
    ["ctxpipe-store-twin", "ctxpipe-github-mcp", "ctxpipe-atlassian-mcp"],
    {
      STORE_TWIN_SCRIPT: join(BENCH, "store_twin.py"),
      STORE_TWIN_STORE: store,
      STORE_TWIN_JIRA_URL: "",
      STORE_TWIN_CONFLUENCE_URL: "http://localhost/confluence",
      ATLASSIAN_SNAPSHOT_TOKEN: "snapshot",
    },
  )
  const ask = (script: string) =>
    JSON.parse(
      compose("exec", "-T", "ctxpipe-store-twin", "python", "-c", script),
    )
  // The Atlassian server first: it is the last one to listen.
  const atlassian = ask(
    probe("http://atlassian-snapshot:8083/mcp", "tools/list", {}),
  )
  expect(
    atlassian.result.tools.map((tool: { name: string }) => tool.name),
  ).toContain("confluence_search")
  const github = ask(searchIssues)
  expect(github.server).toBe("github-mcp-server")
  expect(foundUrls(github)).toEqual(["https://github.com/acme/server/issues/7"])
}, 300_000)
