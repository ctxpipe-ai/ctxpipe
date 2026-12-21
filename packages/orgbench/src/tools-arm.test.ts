import { type ChildProcess, execFileSync, spawn } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { parse } from "yaml"

import { frontmatterOf, twinFrontmatter } from "../runner/twin-frontmatter.ts"

/*
 * The arm `tools` of OrgBench (ADR-075, revision 2026-12-01): the source
 * twin (`runner/source_twin.py`), run with python3 on a small corpus of
 * the context repo, as the GitHub MCP server and curl call it; and the
 * runner (`run.py`), the recorder (`record.py`) and the analyzer
 * (`analyze.py`) for the arm.
 */

const BENCH = new URL("../runner/", import.meta.url).pathname

const ISSUE = `---
source: github
type: issue
id: MDU6SXNzdWU1NjkyNzgxNjU=
number: 7
repository: acme/server
url: https://github.com/acme/server/issues/7
title: Caching of rendered previews breaks when the upstream server changes the
  content type
state: closed
stateReason: completed
author: person-0012
authorType: human
labels:
  - bug
  - "area: previews"
assignees: []
createdAt: 2026-03-01T10:00:00Z
updatedAt: 2026-04-01T10:00:00Z
closedAt: 2026-04-01T10:00:00Z
closedBy: []
sources:
  - sources/git/github.com/acme-server.md
---

# Caching of rendered previews breaks when the upstream server changes the content type

The preview cache keys on the URL only.

## Comments

### 2026-03-02T10:00:00Z · person-0034

We decided to key the cache on the content type too, in preview_key.

### 2026-03-03T10:00:00Z · ci-helper[bot] (bot)

Labels updated.
`

const PULL = `---
source: github
type: pull_request
id: 3001
number: 9
repository: acme/server
url: https://github.com/acme/server/pull/9
title: "previews: Key the cache on the content type."
state: closed
merged: true
draft: false
author: person-0034
authorType: human
base:
  ref: main
  sha: "1111111111111111111111111111111111111111"
head:
  ref: preview-cache
  sha: "2222222222222222222222222222222222222222"
reviewDecision: null
labels: []
requestedReviewers: []
createdAt: 2026-03-05T10:00:00Z
updatedAt: 2026-03-07T10:00:00Z
mergedAt: 2026-03-07T10:00:00Z
files:
  - path: server/previews.py
    status: modified
requiredChecks: []
sources:
  - sources/git/github.com/acme-server.md
---

# previews: Key the cache on the content type.

Fixes #7.

## Reviews

### person-0012 — APPROVED

2026-03-06T10:00:00Z

Looks good.

## Conversation

### 2026-03-06T09:00:00Z · person-0012

\`server/previews.py:42\`

Use the normalized type here.

### 2026-03-07T10:00:00Z · person-0012

Merged, thanks!
`

const topic = (
  first: number,
  name: string,
  messages: Array<[string, string, string]>,
) => `---
source: zulip
type: topic
realm: https://chat.zulip.org
channel: backend
channelId: 3
topic: ${name}
resolved: false
url: https://chat.zulip.org/#narrow/channel/3/near/${first}
firstMessageId: ${first}
firstMessageAt: ${messages[0]?.[1]}
lastMessageAt: ${messages.at(-1)?.[1]}
messages: ${messages.length}
---

# ${name}
${messages.map(([who, at, text]) => `\n### ${who} · ${at}\n\n${text}\n`).join("")}`

function writeCorpus(base = tmpdir()): string {
  const dir = mkdtempSync(join(base, "orgbench-twin-"))
  mkdirSync(join(dir, "github", "issues", "acme", "server"), {
    recursive: true,
  })
  mkdirSync(join(dir, "github", "pulls", "acme", "server"), {
    recursive: true,
  })
  mkdirSync(join(dir, "chat", "zulip", "3"), { recursive: true })
  writeFileSync(join(dir, "github", "issues", "acme", "server", "7.md"), ISSUE)
  writeFileSync(
    join(dir, "github", "pulls", "acme", "server", "9--3001.md"),
    PULL,
  )
  writeFileSync(
    join(dir, "chat", "zulip", "3", "1000.md"),
    topic(1000, "preview cache", [
      ["person-0034", "2026-03-01T00:00:00Z", "Should previews be cached?"],
      [
        "person-0012",
        "2026-03-01T12:00:00Z",
        "Yes, keyed on the content type.",
      ],
    ]),
  )
  writeFileSync(
    join(dir, "chat", "zulip", "3", "1100.md"),
    topic(1100, "release notes", [
      ["person-0012", "2026-03-02T00:00:00Z", "The release is out."],
    ]),
  )
  // The host step of corpus.py: the frontmatter as JSON, for the twin.
  writeFileSync(
    join(dir, "frontmatter.json"),
    JSON.stringify(twinFrontmatter(dir)),
  )
  return dir
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const address = probe.address()
      const port = typeof address === "object" && address ? address.port : 0
      probe.close(() => resolve(port))
    })
  })

describe("the frontmatter of the twin", () => {
  it("reads each value as the mirrors wrote it, with the YAML parser of the mirrors", () => {
    expect(
      frontmatterOf(
        "---\ntitle: on\ncreatedAt: 2026-03-01T00:00:00Z\nversion: '1.5'\nnumber: 7\nlabels: []\nmerged: false\nbody: |\n  two\n  lines\n---\n\n# x\n",
      ),
    ).toEqual({
      title: "on",
      createdAt: "2026-03-01T00:00:00Z",
      version: "1.5",
      number: 7,
      labels: [],
      merged: false,
      body: "two\nlines\n",
    })
    expect(frontmatterOf("# no frontmatter\n")).toBeNull()
  })
})

describe("the source twin of the arm tools", () => {
  let twin: ChildProcess
  let base: string
  let out: string

  beforeAll(async () => {
    const corpus = writeCorpus()
    out = mkdtempSync(join(tmpdir(), "orgbench-twin-out-"))
    const port = await freePort()
    twin = spawn(
      "python3",
      [
        join(BENCH, "source_twin.py"),
        "--data",
        corpus,
        "--port",
        String(port),
        "--host",
        "127.0.0.1",
        "--out",
        out,
      ],
      { stdio: "ignore" },
    )
    base = `http://127.0.0.1:${port}`
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        await fetch(`${base}/health`)
        return
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
  })

  afterAll(() => {
    twin.kill()
  })

  const get = async (path: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${path}`, { headers })
    return {
      status: response.status,
      headers: response.headers,
      body: await response.json(),
    }
  }

  it("serves an issue and its comments in the shape of the GitHub REST API", async () => {
    const issue = await get("/api/v3/repos/acme/server/issues/7")
    expect(issue.status).toBe(200)
    expect(issue.body).toMatchObject({
      number: 7,
      id: 569278165,
      title:
        "Caching of rendered previews breaks when the upstream server changes the content type",
      body: "The preview cache keys on the URL only.",
      html_url: "https://github.com/acme/server/issues/7",
      state: "closed",
      state_reason: "completed",
      comments: 2,
      user: { login: "person-0012", type: "User" },
      labels: [{ name: "bug" }, { name: "area: previews" }],
    })
    expect(issue.headers.get("x-oauth-scopes")).toContain("repo")
    const comments = await get("/api/v3/repos/acme/server/issues/7/comments")
    expect(
      comments.body.map(
        (c: { user: { login: string; type: string }; body: string }) => [
          c.user.login,
          c.user.type,
          c.body,
        ],
      ),
    ).toEqual([
      [
        "person-0034",
        "User",
        "We decided to key the cache on the content type too, in preview_key.",
      ],
      ["ci-helper[bot]", "Bot", "Labels updated."],
    ])
  })

  it("serves a pull request with its reviews, review comments and files, and no diff", async () => {
    const pull = await get("/api/v3/repos/acme/server/pulls/9")
    expect(pull.body).toMatchObject({
      number: 9,
      merged: true,
      body: "Fixes #7.",
      head: { ref: "preview-cache", sha: "2".repeat(40) },
      html_url: "https://github.com/acme/server/pull/9",
    })
    const asIssue = await get("/api/v3/repos/acme/server/issues/9")
    expect(asIssue.body.pull_request.html_url).toBe(
      "https://github.com/acme/server/pull/9",
    )
    expect(
      (await get("/api/v3/repos/acme/server/pulls/9/reviews")).body,
    ).toMatchObject([
      {
        state: "APPROVED",
        body: "Looks good.",
        user: { login: "person-0012" },
      },
    ])
    expect(
      (await get("/api/v3/repos/acme/server/pulls/9/comments")).body,
    ).toMatchObject([
      {
        path: "server/previews.py",
        line: 42,
        body: "Use the normalized type here.",
      },
    ])
    expect(
      (await get("/api/v3/repos/acme/server/issues/9/comments")).body,
    ).toMatchObject([{ body: "Merged, thanks!" }])
    expect((await get("/api/v3/repos/acme/server/pulls/9/files")).body).toEqual(
      [{ filename: "server/previews.py", status: "modified" }],
    )
    const diff = await get("/api/v3/repos/acme/server/pulls/9", {
      accept: "application/vnd.github.v3.diff",
    })
    expect(diff.status).toBe(404)
  })

  const search = async (q: string) =>
    (await get(`/api/v3/search/issues?q=${encodeURIComponent(q)}`)).body as {
      total_count: number
      items: Array<{ number: number }>
    }
  const numbers = async (q: string) =>
    (await search(q)).items.map((i) => i.number)

  it("searches issues with the AND of the words and the qualifiers, best match first", async () => {
    // A base form matches its inflections ("key" matches "keys"); the title
    // weighs more: both words are in the title of the pull request.
    expect(await numbers("repo:acme/server key cache")).toEqual([9, 7])
    expect(
      (await search("repo:acme/server cache kubernetes")).total_count,
    ).toBe(0)
    expect(await numbers("repo:acme/server is:pr cache")).toEqual([9])
    expect(await numbers('repo:acme/server label:"area: previews"')).toEqual([
      7,
    ])
    expect(await numbers("org:acme created:>2026-03-04")).toEqual([9])
    expect(await numbers('org:acme "upstream server" in:title')).toEqual([7])
    expect((await get("/api/v3/search/code?q=cache")).status).toBe(422)
  })

  it("matches the words as real GitHub search does", async () => {
    // An inflection matches only itself, and a word is no prefix.
    expect(await numbers("repo:acme/server keys")).toEqual([7])
    expect(await numbers("repo:acme/server keyed")).toEqual([])
    expect(await numbers("repo:acme/server previ")).toEqual([])
    // A word with `_` or `.` is one word, not the AND of its parts.
    expect(await numbers("repo:acme/server preview_key")).toEqual([7])
    expect(await numbers("repo:acme/server key_preview")).toEqual([])
    // A phrase matches across punctuation.
    expect(await numbers('repo:acme/server "previews key"')).toEqual([9])
    // A number matches the number of the item.
    expect(await numbers("repo:acme/server 9")).toEqual([9])
    expect(await numbers("repo:acme/server #9")).toEqual([9])
    // `-` negates only a qualifier; NOT negates a word.
    expect(await numbers("org:acme cache -normalized")).toEqual([9])
    expect(await numbers("org:acme cache NOT normalized")).toEqual([7])
    expect(await numbers("org:acme cache -is:pr")).toEqual([7])
  })

  it("answers the GraphQL queries of the GitHub MCP server as a server with no issue fields", async () => {
    const graphql = async (query: string, variables: object) =>
      (await (
        await fetch(`${base}/api/graphql`, {
          method: "POST",
          body: JSON.stringify({ query, variables }),
        })
      ).json()) as {
        data?: Record<string, unknown>
        errors?: Array<{ message: string }>
      }
    const fields = await graphql(
      "query($ids:[ID!]!){nodes(ids: $ids){... on Issue{id,issueFieldValues(first: 25){nodes{__typename}}}}}",
      { ids: ["MDU6SXNzdWU1NjkyNzgxNjU="] },
    )
    expect(fields.errors?.[0]?.message).toBe(
      "Field 'issueFieldValues' doesn't exist on type 'Issue'",
    )
    const threads = await graphql(
      "query($owner:String!$repo:String!$prNum:Int!$first:Int!$after:String$commentsPerThread:Int!){repository(owner: $owner, name: $repo){pullRequest(number: $prNum){reviewThreads(first: $first, after: $after){nodes{id}}}}}",
      { owner: "acme", repo: "server", prNum: 9, first: 10, after: null },
    )
    expect(threads.data).toMatchObject({
      repository: {
        pullRequest: {
          reviewThreads: {
            totalCount: 1,
            nodes: [
              {
                comments: { nodes: [{ path: "server/previews.py", line: 42 }] },
              },
            ],
          },
        },
      },
    })
    const issues = await graphql(
      "query($owner:String!$repo:String!$first:Int!$after:String$states:[IssueState!]!$orderBy:IssueOrderField!$direction:OrderDirection!){repository(owner: $owner, name: $repo){issues(first: $first, after: $after, states: $states, orderBy: {field: $orderBy, direction: $direction}){nodes{number}},isPrivate}}",
      {
        owner: "acme",
        repo: "server",
        first: 10,
        states: ["CLOSED"],
        orderBy: "CREATED_AT",
        direction: "DESC",
      },
    )
    expect(issues.data).toMatchObject({
      repository: {
        issues: { totalCount: 1, nodes: [{ number: 7, state: "CLOSED" }] },
        isPrivate: false,
      },
    })
  })

  it("serves the chat as a Zulip server: channels, topics, and messages by narrow and search", async () => {
    expect((await get("/api/v1/streams")).body.streams).toMatchObject([
      { stream_id: 3, name: "backend" },
    ])
    expect(
      (await get("/api/v1/users/me/3/topics")).body.topics.map(
        (t: { name: string }) => t.name,
      ),
    ).toEqual(["release notes", "preview cache"])
    const narrow = encodeURIComponent(
      JSON.stringify([
        { operator: "channel", operand: "backend" },
        { operator: "topic", operand: "preview cache" },
      ]),
    )
    const topicMessages = await get(
      `/api/v1/messages?anchor=oldest&num_before=0&num_after=10&apply_markdown=false&narrow=${narrow}`,
    )
    const ids = topicMessages.body.messages.map((m: { id: number }) => m.id)
    // The first message keeps its real id; the next one gets an id of its time.
    expect(ids[0]).toBe(1000)
    expect(ids[1]).toBeGreaterThan(1000)
    expect(ids[1]).toBeLessThan(1100)
    expect(topicMessages.body).toMatchObject({
      result: "success",
      found_oldest: true,
      found_newest: true,
      messages: [
        {
          sender_full_name: "person-0034",
          subject: "preview cache",
          content: "Should previews be cached?",
        },
        {
          sender_full_name: "person-0012",
          content: "Yes, keyed on the content type.",
        },
      ],
    })
    const search = encodeURIComponent(JSON.stringify([["search", "keys type"]]))
    const found = await get(
      `/api/v1/messages?anchor=newest&num_before=10&num_after=0&narrow=${search}`,
    )
    expect(found.body.messages).toMatchObject([
      {
        content: "<p>Yes, keyed on the content type.</p>",
        content_type: "text/html",
      },
    ])
    expect((await get("/api/v1/messages?anchor=newest")).body.result).toBe(
      "error",
    )
  })

  it("counts each request by route in calls.json", () => {
    const calls = JSON.parse(readFileSync(join(out, "calls.json"), "utf8"))
    expect(calls.github["repos/acme/server/issues/{n}"]).toBe(2)
    expect(calls.github.graphql).toBe(3)
    expect(calls.zulip.messages).toBe(3)
    expect(calls.statuses["404"]).toBe(1)
  })
})

describe("the start of the source tools of a trial", () => {
  // Harbor 0.27 starts a trial with `docker compose up --detach --wait`, and
  // starts Claude Code when that command returns. Claude Code connects to
  // each MCP server one time. The GitHub MCP server asks the twin for the
  // scopes of the token (GET /api/v3/) before it answers, and the twin
  // answers only after it loads the corpus. This test runs source-tools.yaml
  // with the real images on a corpus that takes some seconds to load.
  const project = `orgbench-source-tools-${process.pid}`
  const compose = (args: string[], env: NodeJS.ProcessEnv) =>
    execFileSync(
      "docker",
      [
        "compose",
        "-p",
        project,
        "-f",
        join(BENCH, "source-tools.yaml"),
        ...args,
      ],
      { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] },
    )
  let env: NodeJS.ProcessEnv
  let out: string
  // Under the home folder: Colima shares only that folder with Docker.
  let base: string

  beforeAll(() => {
    mkdirSync(join(homedir(), ".cache"), { recursive: true })
    base = mkdtempSync(join(homedir(), ".cache", "orgbench-source-tools-"))
    const corpus = writeCorpus(base)
    const filler = "The preview cache keys on the URL only. ".repeat(40)
    for (let i = 0; i < 10_000; i++)
      writeFileSync(
        join(corpus, "github", "issues", "acme", "server", `${1000 + i}.md`),
        ISSUE.replaceAll("number: 7", `number: ${1000 + i}`)
          .replaceAll("issues/7", `issues/${1000 + i}`)
          .replace(/^# .*$/m, `# Filler issue ${i}\n\n${filler}`),
      )
    writeFileSync(
      join(corpus, "frontmatter.json"),
      JSON.stringify(twinFrontmatter(corpus)),
    )
    out = join(base, "out")
    mkdirSync(out)
    env = {
      ...process.env,
      SOURCE_TWIN_SCRIPT: join(BENCH, "source_twin.py"),
      SOURCE_TWIN_GITHUB: join(corpus, "github"),
      SOURCE_TWIN_CHAT: join(corpus, "chat"),
      SOURCE_TWIN_FRONTMATTER: join(corpus, "frontmatter.json"),
      SOURCE_TWIN_OUT: out,
    }
  }, 300_000)

  afterAll(() => {
    if (env) compose(["down", "--volumes", "--remove-orphans"], env)
    if (base) rmSync(base, { recursive: true, force: true })
  }, 120_000)

  it("serves the GitHub MCP server on the loaded twin when `up --wait` returns", () => {
    compose(["up", "--detach", "--wait"], env)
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
_, call = post({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "search_issues", "arguments": {"query": "repo:acme/server content type"}}}, sid)
print(json.dumps({"server": init[0]["result"]["serverInfo"]["name"], "search": call[0]["result"]["content"][0]["text"]}))
`
    const answer = JSON.parse(
      compose(
        ["exec", "-T", "ctxpipe-source-twin", "python", "-c", probe],
        env,
      ),
    )
    expect(answer.server).toBe("github-mcp-server")
    expect(answer.search).toContain("https://github.com/acme/server/issues/7")
    // The readiness checks are no request of the agent: each counted
    // request is a GitHub request of the MCP server.
    const calls = JSON.parse(readFileSync(join(out, "calls.json"), "utf8"))
    expect(calls.requests).toBe(
      Object.values(calls.github as Record<string, number>).reduce(
        (sum, n) => sum + n,
        0,
      ),
    )
  }, 300_000)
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

describe("the text search of the store twin", () => {
  it("keeps a number as a word, and drops a fuzzy or boost suffix", () => {
    const result = JSON.parse(
      python(
        `import store_twin
texts = ["upgrade to java 21", "java 17 only", "the checkpoint timeout"]
print(json.dumps({query: [store_twin.text_query(query)[0](text) for text in texts] for query in ("java 21", "checkpoint~2 timeout^3")}))`,
      ),
    )
    expect(result["java 21"]).toEqual([true, false, false])
    expect(result["checkpoint~2 timeout^3"]).toEqual([false, false, true])
  })

  it("puts a review reply in the thread of the comment that it answers", () => {
    const result = JSON.parse(
      python(
        `import store_twin, source_twin, tempfile
from pathlib import Path
user = {"login": "alice", "type": "User"}
record = {
  "issue": {"id": 11, "number": 5, "title": "t", "body": "b", "state": "closed", "state_reason": None, "user": user, "labels": [], "assignees": [], "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-02T00:00:00Z", "closed_at": "2026-01-02T00:00:00Z", "html_url": "https://github.com/acme/server/pull/5"},
  "pull": {"id": 99, "state": "closed", "merged": True, "merged_at": "2026-01-02T00:00:00Z", "draft": False, "base": {"ref": "main", "sha": None}, "head": {"ref": "x", "sha": None}, "requested_reviewers": []},
  "comments": [], "reviews": [], "files": [],
  "review_comments": [
    {"id": 101, "user": user, "body": "why?", "created_at": "2026-01-01T01:00:00Z", "path": "a.py", "line": 3},
    {"id": 102, "user": {"login": "bob", "type": "User"}, "body": "because", "created_at": "2026-01-01T02:00:00Z", "path": "a.py", "line": 3, "in_reply_to_id": 101},
    {"id": 103, "user": user, "body": "other", "created_at": "2026-01-01T03:00:00Z", "path": "b.py", "line": 1},
    {"id": 104, "user": user, "body": "first reply", "created_at": "2026-01-01T04:00:00Z", "path": "c.py", "line": 2, "in_reply_to_id": 90},
    {"id": 105, "user": {"login": "bob", "type": "User"}, "body": "second reply", "created_at": "2026-01-01T05:00:00Z", "path": "c.py", "line": 2, "in_reply_to_id": 90},
  ],
}
store = Path(tempfile.mkdtemp())
(store / "github" / "acme" / "server").mkdir(parents=True)
(store / "github" / "acme" / "server" / "5.json").write_text(json.dumps(record))
snapshot = store_twin.StoreSnapshot(store)
item = snapshot.items[("acme", "server", 5)]
github = source_twin.GitHub(snapshot)
threads = github.graphql({"query": "query { reviewThreads }", "variables": {"owner": "acme", "repo": "server", "prNum": 5}})["data"]["repository"]["pullRequest"]["reviewThreads"]["nodes"]
rest = [github.review_comment(item, c, i) for i, c in enumerate(item["reviewComments"])]
print(json.dumps({"threads": [[c["body"] for c in t["comments"]["nodes"]] for t in threads], "replyTo": [c.get("in_reply_to_id") for c in rest]}))`,
      ),
    )
    // The replies of a first comment that the freeze left out (id 90) share one thread.
    expect(result.threads).toEqual([
      ["why?", "because"],
      ["other"],
      ["first reply", "second reply"],
    ])
    expect(result.replyTo).toEqual([null, 101, null, 90, 90])
  })

  it("ranks a word of a short summary above many hits in a long log", () => {
    const result = JSON.parse(
      python(
        `import store_twin
log = " ".join(["at org.apache.flink.minicluster.run(minicluster.java:21)"] * 300)
items = [
  {"key": "log", "text": {"summary": "a test fails on ci", "description": log}},
  {"key": "summary", "text": {"summary": "minicluster can deadlock at shut down", "description": "the minicluster waits for itself"}},
  {"key": "other", "text": {"summary": "a scheduler bug", "description": "nothing to see"}},
]
words = [(store_twin.text_query("minicluster")[1], ["summary", "description"])]
scores = store_twin.rank(items, words, {"summary": 3.0, "description": 1.0})
print(json.dumps(sorted((i["key"] for i in items if scores.get(id(i))), key=lambda k: -scores[id(next(i for i in items if i["key"] == k))])))`,
      ),
    )
    expect(result).toEqual(["summary", "log"])
  })
})

describe("the runner, recorder and analyzer of the arm tools", () => {
  it("mounts only the repositories of the question, adds the source tools, and keys the cache on the twin", () => {
    const result = JSON.parse(
      python(
        `import run
from pathlib import Path
from types import SimpleNamespace
config = json.load(open(run.BENCH / "arms.json"))
twin = config["twins"]["zulip-v2"]
args = SimpleNamespace(out=Path("/runs/x"))
model = config["models"]["haiku"]
corpus = Path("/corpus/view")
task = run.BENCH.parent / "tasks" / "zulip-v2" / "zulip-t5-zulip-terminal-1663"
job = run.job_config(args, config, twin, "tools", config["arms"]["tools"], model, task, "r1", corpus)
import os
os.environ.update(ANTHROPIC_BASE_URL="https://example.invalid", ANTHROPIC_AUTH_TOKEN="model-key")
env = run.harbor_env(args, config, twin, config["arms"]["tools"], model, "r1", None, corpus)
print(json.dumps({
  "job": job,
  "env": {k: v for k, v in env.items() if k.startswith(("SOURCE_TWIN", "GITHUB_SNAPSHOT", "MCP_PROXY"))},
  "preamble": run.preamble(config, twin, config["arms"]["tools"], "tools", run.task_repos(task)),
  # The Harbor of the host is no part of the key that this test checks.
  "keys": [(setattr(run, "version", lambda name: "1.0"), run.cache_key(config, twin, arm, model, task, 1, None))[1] for arm in ("tools", "b1plus")],
}))`,
      ),
    )
    const { job, env, preamble, keys } = result
    expect(job.environment.mounts).toEqual([
      {
        type: "bind",
        source: "/corpus/view/repos/zulip",
        target: "/app/org/repos/zulip",
        read_only: true,
      },
      {
        type: "bind",
        source: "/corpus/view/repos/zulip-terminal",
        target: "/app/org/repos/zulip-terminal",
        read_only: true,
      },
    ])
    expect(
      job.environment.extra_docker_compose.map((f: string) =>
        f.split("/").at(-1),
      ),
    ).toEqual([
      "model-gateway.yaml",
      "egress-sidecar.yaml",
      "source-tools.yaml",
    ])
    expect(job.agents[0].extra_allowed_hosts).toEqual([
      "ctxpipe-model-gateway",
      "github-snapshot",
      "zulip-snapshot",
    ])
    expect(job.agents[0].mcp_servers).toEqual([
      {
        name: "github",
        transport: "streamable-http",
        url: "http://github-snapshot:8082/",
        // oxlint-disable-next-line no-template-curly-in-string -- Compose expands the variable, not JavaScript
        headers: { Authorization: "Bearer ${GITHUB_SNAPSHOT_TOKEN}" },
      },
    ])
    expect(env).toEqual({
      GITHUB_SNAPSHOT_TOKEN: "ghp_orgbench-snapshot",
      SOURCE_TWIN_SCRIPT: join(BENCH, "source_twin.py"),
      SOURCE_TWIN_GITHUB: "/corpus/view/github",
      SOURCE_TWIN_CHAT: "/corpus/view/chat",
      // Beside the views, so that no arm sees it (corpus.py).
      SOURCE_TWIN_FRONTMATTER: expect.stringMatching(
        /\/\.cache\/ctxpipe-bench\/corpus\/twin\/view-frontmatter\.json$/,
      ),
      SOURCE_TWIN_OUT: "/runs/x/sources/r1",
    })
    expect(preamble).toContain("GET /api/v1/users/me/{channel_id}/topics")
    expect(preamble).not.toMatch(/\/app\/org\/(github|chat)|ctxpipe/)
    expect(keys[0]).not.toBe(keys[1])
  })

  it("gives each build of the arm ctx the sources text of its twin", () => {
    const result = JSON.parse(
      python(
        `import run
config = json.load(open(run.BENCH / "arms.json"))
twin = config["twins"]["flink-v1"]
print(json.dumps([run.preamble(config, twin, config["arms"]["ctx"], name, [("apache/flink", "flink")]) for name in ("ctx", "ctx:kept", "ctx:c1")]))`,
      ),
    )
    for (const preamble of result)
      expect(preamble).toContain("the issues (in the Linear shape)")
  })

  it("gives the arms checkout, tools and ctx the same checkout, and the same words except the sources", () => {
    const result = JSON.parse(
      python(
        `import run
from pathlib import Path
from types import SimpleNamespace
config = json.load(open(run.BENCH / "arms.json"))
twin = config["twins"]["zulip-v2"]
args = SimpleNamespace(out=Path("/runs/x"))
model = config["models"]["haiku"]
task = run.BENCH.parent / "tasks" / "zulip-v2" / "zulip-t5-zulip-terminal-1663"
print(json.dumps({arm: {
  "mounts": run.job_config(args, config, twin, arm, config["arms"][arm], model, task, "r1", Path("/corpus/view"))["environment"]["mounts"],
  "preamble": run.preamble(config, twin, config["arms"][arm], arm, run.task_repos(task)),
} for arm in ("checkout", "tools", "ctx")}))`,
      ),
    )
    const checkout =
      "The repositories of the question are checked out at the snapshot commit: https://github.com/zulip/zulip in /app/org/repos/zulip, https://github.com/zulip/zulip-terminal in /app/org/repos/zulip-terminal."
    for (const arm of ["checkout", "tools", "ctx"]) {
      expect(result[arm].mounts).toEqual(result.checkout.mounts)
      expect(result[arm].preamble).toContain(checkout)
      expect(result[arm].preamble).toMatch(
        /Use only those sources, not the web\./,
      )
    }
    expect(result.checkout.preamble).not.toMatch(
      /GitHub MCP|ctxpipe|Zulip REST/,
    )
    expect(result.ctx.preamble).toContain("ctxpipe MCP tools")
    expect(result.ctx.preamble).not.toContain("/app is empty")
    // Only the sentence of the sources differs: the text before and after it is the same.
    const around = (text: string) => [
      text.slice(0, text.indexOf(checkout)),
      text.slice(text.indexOf("Use only those sources")),
    ]
    expect(around(result.tools.preamble)).toEqual(
      around(result.checkout.preamble),
    )
    expect(around(result.ctx.preamble)).toEqual(
      around(result.checkout.preamble),
    )
  })

  it("reports each arm against the arm tools, and a run with no source call as tool not used", () => {
    const dir = mkdtempSync(join(tmpdir(), "orgbench-tools-report-"))
    const tasks = join(dir, "tasks")
    const ids = ["task-0", "task-1", "task-2"]
    for (const id of ids) {
      mkdirSync(join(tasks, id), { recursive: true })
      writeFileSync(join(tasks, id, "task.toml"), `[metadata]\nfamily = "T5"\n`)
    }
    writeFileSync(
      join(dir, "invocation.json"),
      JSON.stringify({
        twin: "zulip-v2",
        tasksDir: tasks,
        tier: "dev",
        aggregateOnly: false,
        mcpUrl: "x",
      }),
    )
    const record = (
      arm: string,
      task: string,
      score: number,
      extra: object = {},
    ) =>
      JSON.stringify({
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
        mcpCalls: 0,
        goldCount: 2,
        argErrors: 0,
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        gatewayCostUsd: 0.1,
        runCapUsd: 0.3,
        server: {},
        wallSeconds: 1,
        agentSeconds: 1,
        turns: 5,
        ...extra,
      })
    writeFileSync(
      join(dir, "runs.jsonl"),
      [
        record("tools", "task-0", 0.2, {
          mcpCalls: 4,
          sources: {
            github: { "search/issues": 2 },
            zulip: { messages: 3 },
            jira: { "rest/api/{n}/issue": 2, "rest/api/{n}/search": 1 },
            confluence: {},
            statuses: { 200: 8 },
          },
        }),
        record("tools", "task-1", 0.4, {
          sources: { github: {}, zulip: { messages: 1 } },
        }),
        record("tools", "task-2", 0, { sources: { github: {}, zulip: {} } }),
        record("b1plus", "task-0", 0.5),
        record("b1plus", "task-1", 0.5),
        record("b1plus", "task-2", 0.5),
      ].join("\n"),
    )
    python(
      "import analyze; from pathlib import Path; analyze.write_report(Path(sys.argv[2]))",
      dir,
    )
    const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"))
    const group = report.groups[0]
    expect(group.pairedTools.b1plus).toMatchObject({ tasks: 3, delta: 0.3 })
    expect(group.paired.tools).toMatchObject({ tasks: 3, delta: -0.3 })
    expect(group.arms.tools.sources).toEqual({
      mcpCalls: 4,
      tasksWithZeroSourceCalls: 1,
      requests: {
        github: { "search/issues": 2 },
        jira: { "rest/api/{n}/issue": 2, "rest/api/{n}/search": 1 },
        zulip: { messages: 4 },
      },
    })
    expect(group.arms.tools.failureClasses).toMatchObject({
      "tool not used": 1,
    })
    const markdown = readFileSync(join(dir, "report.md"), "utf8")
    expect(markdown).toContain(
      "**b1plus − tools:** mean delta 0.3 over 3 tasks",
    )
    expect(markdown).toContain("; jira 3 {")
  })
})

describe("the egress sidecar of each trial", () => {
  it("gives each arm Harbor's gost config of the pinned Harbor with a read timeout of 300 s", () => {
    const file = readFileSync(join(BENCH, "egress-sidecar.yaml"), "utf8")
    // The copy names the Harbor of requirements.in: a bump needs a new copy.
    const pin = /^harbor==(\S+)$/m.exec(
      readFileSync(join(BENCH, "requirements.in"), "utf8"),
    )?.[1]
    expect(file).toContain(`the gost.yaml of Harbor ${pin} (requirements.in)`)
    const compose = parse(file)
    expect(
      compose.services["harbor-docker-egress-control-sidecar"].configs,
    ).toEqual([
      { source: "egress-gost", target: "/opt/egress-sidecar/gost.yaml" },
    ])
    const gost = parse(compose.configs["egress-gost"].content)
    expect(gost.services[0]).toMatchObject({
      bypass: "allowlist",
      handler: {
        type: "red",
        metadata: { sniffing: true, readTimeout: "300s" },
      },
    })
    expect(gost.bypasses[0]).toMatchObject({
      name: "allowlist",
      whitelist: true,
      file: { path: "/opt/egress-sidecar/allowlist.txt" },
    })
    // run.py adds the file to the trial of each arm (an arm with gold
    // context reads files of a real corpus, so this test leaves it out).
    const files = JSON.parse(
      python(
        `import run
from pathlib import Path
from types import SimpleNamespace
config = json.load(open(run.BENCH / "arms.json"))
twin = config["twins"]["zulip-v2"]
task = run.BENCH.parent / "tasks" / "zulip-v2" / "zulip-t5-zulip-terminal-1663"
model = config["models"]["haiku"]
print(json.dumps({arm: [Path(f).name for f in run.job_config(SimpleNamespace(out=Path("/runs/x")), config, twin, arm, config["arms"][arm], model, task, "r1", Path("/corpus/view"))["environment"]["extra_docker_compose"]] for arm in config["arms"] if not config["arms"][arm]["goldContext"]}))`,
      ),
    ) as Record<string, string[]>
    expect(Object.keys(files).length).toBeGreaterThan(0)
    for (const list of Object.values(files))
      expect(list).toContain("egress-sidecar.yaml")
  })

  it("gives a baseline a new cache key when the egress sidecar config changes", () => {
    // A cached baseline ran with one sidecar config: another config is a new key.
    const keys = JSON.parse(
      python(
        `import run
from pathlib import Path
config = json.load(open(run.BENCH / "arms.json"))
twin = config["twins"]["zulip-v2"]
task = run.BENCH.parent / "tasks" / "zulip-v2" / "zulip-t5-zulip-terminal-1663"
model = config["models"]["haiku"]
run.version = lambda name: "1.0"
key = lambda: run.cache_key(config, twin, "checkout", model, task, 1, None)
before = key()
read = Path.read_bytes
Path.read_bytes = lambda path: read(path) + (b"# other" if path.name == "egress-sidecar.yaml" else b"")
print(json.dumps([before, key()]))`,
      ),
    ) as string[]
    expect(keys[0]).not.toBe(keys[1])
  })
})
