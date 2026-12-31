import { http, HttpResponse } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest"

import { runCli } from "../src/cli.js"

const origin = "https://example.test"
const key = "ctxp_test_only"
const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
beforeEach(() => {
  vi.stubEnv("CTXPIPE_API_KEY", key)
})
afterEach(() => {
  server.resetHandlers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  process.exitCode = undefined
})
afterAll(() => server.close())

function reply(result: Record<string, unknown>) {
  const requests: Request[] = []
  server.use(
    http.post(`${origin}/mcp`, ({ request }) => {
      requests.push(request)
      return HttpResponse.json({ jsonrpc: "2.0", id: 1, result })
    }),
  )
  return requests
}

async function run(...args: string[]) {
  const out = vi.spyOn(console, "log").mockImplementation(() => undefined)
  const err = vi.spyOn(console, "error").mockImplementation(() => undefined)
  await runCli([...args, "--base-url", origin])
  return {
    stdout: out.mock.calls.flat().join("\n"),
    stderr: err.mock.calls.flat().join("\n"),
  }
}

it("searches one Workspace and prints the whole structured page, with no protocol envelope", async () => {
  const page = {
    served: { workspace: "store", branch: "main", sha: "abc" },
    hits: [{ ref: "a.md", lines: "1-2", text: "old" }],
    partial: true,
    partialReason: "timeout",
    cursor: "page2",
  }
  const requests = reply({ structuredContent: page })
  const result = await run(
    "search",
    "why retry?",
    "--org",
    "example",
    "--workspace",
    "store",
    "--limit",
    "3",
    "--cursor",
    "page1",
    "--json",
  )
  expect(JSON.parse(result.stdout)).toEqual(page)
  expect(result.stderr).toBe("")
  expect(requests).toHaveLength(1)
  expect(requests[0]?.headers.get("x-api-key")).toBe(key)
  expect(await requests[0]?.json()).toMatchObject({
    method: "tools/call",
    params: {
      name: "search_knowledge",
      arguments: {
        org: "example",
        workspace: "store",
        query: "why retry?",
        limit: 3,
        cursor: "page1",
      },
      _meta: { "io.modelcontextprotocol/clientInfo": { name: "ctxpipe-cli" } },
    },
  })
})

it.each([
  [
    ["workspaces", "--workspace", "store"],
    "list_workspaces",
    { workspace: "store" },
  ],
  [
    ["read", "a.md", "b.md", "--branch", "draft"],
    "read_file",
    { refs: ["a.md", "b.md"], branch: "draft" },
  ],
  [
    ["follow", "a.md", "--intent", "why"],
    "follow_links",
    { seeds: ["a.md"], intent: "why" },
  ],
  [
    ["ls", "src", "--repository", "demo/lib"],
    "list_files",
    { repository: "demo/lib", path: "src" },
  ],
  [
    [
      "code",
      "example",
      "--language",
      "python",
      "--exclude-repositories",
      "demo/local",
    ],
    "search_code",
    {
      query: "example",
      mode: "literal",
      language: "python",
      excludeRepositories: ["demo/local"],
    },
  ],
  [
    ["symbol", "foo", "--relation", "callers"],
    "find_symbol",
    { symbol: "foo", relation: "callers", excludeRepositories: [] },
  ],
] as const)("maps %j to one scoped read", async (argv, tool, args) => {
  const requests = reply({ structuredContent: {} })
  await run(...argv, "--json", "--org", "example")
  expect(await requests[0]?.json()).toMatchObject({
    params: { name: tool, arguments: { ...args, org: "example" } },
  })
})

it("opens the lines of a source, strips terminal escapes, and shows where to continue", async () => {
  const page = {
    files: [
      {
        ref: "notes.md",
        served: { branch: "main", sha: "abc" },
        startLine: 1,
        endLine: 2,
        content: "Why?\n\x1b[31mBecause.",
        nextStartLine: 3,
      },
    ],
  }
  server.use(
    http.post(
      `${origin}/mcp`,
      () =>
        new HttpResponse(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { structuredContent: page },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    ),
  )
  const { stdout } = await run("read", "notes.md")
  expect(stdout).toContain("notes.md")
  expect(stdout).toContain("main@abc")
  expect(stdout).toContain("Why?\nBecause.")
  expect(stdout).toContain("--start-line 3")
  expect(stdout).not.toContain("\x1b")
})

it("shows the passages of a hit, its lines, linked evidence, warnings and cursor", async () => {
  reply({
    structuredContent: {
      hits: [
        {
          ref: "a.md",
          lines: "3-9, 14-20",
          text: "Retry once\n\n[…]\n\nThe provider limits calls",
          linked: [
            {
              relation: "closed by",
              ref: "pr.md",
              state: "merged",
              reason: "Closes the retry incident",
            },
          ],
        },
      ],
      partial: true,
      partialReason: "timeout",
      cursor: "more",
    },
  })
  const { stdout } = await run("search", "retry")
  for (const part of [
    "a.md:3-9, 14-20",
    "Retry once\n\n[…]\n\nThe provider limits calls",
    "closed by  pr.md  merged  Closes the retry incident",
    "timeout",
    "--cursor more",
  ])
    expect(stdout).toContain(part)
})

it("shows the pull requests behind a file, with the reason, the files and the links", async () => {
  const requests = reply({
    structuredContent: {
      workspace: "store",
      served: { branch: "main", sha: "abc" },
      repository: "demo/lib",
      path: "src/limits.ts",
      incomplete: "Older pull requests can be missing.",
      pullRequests: [
        {
          ref: "github/pulls/demo/lib/12--12.md",
          title: "Remove the limit",
          state: "closed without a merge",
          date: "2026-06-01T00:00:00.000Z",
          files: [
            {
              path: "src/limits.ts",
              status: "renamed",
              previousPath: "src/old.ts",
            },
          ],
          moreFiles: 2,
          passage: "One tenant can then stop the service.",
          linked: [{ relation: "closes", ref: "issue.md", state: "closed" }],
        },
      ],
      cursor: "more",
    },
  })
  const { stdout } = await run(
    "history",
    "src/limits.ts",
    "--repository",
    "demo/lib",
    "--limit",
    "5",
  )
  for (const part of [
    "main@abc",
    "Older pull requests can be missing.",
    "github/pulls/demo/lib/12--12.md  Remove the limit  closed without a merge  2026-06-01",
    "One tenant can then stop the service.",
    "renamed  src/limits.ts  from src/old.ts",
    "2 more files",
    "closes  issue.md  closed",
    "--cursor more",
  ])
    expect(stdout).toContain(part)
  expect(await requests[0]?.json()).toMatchObject({
    params: {
      name: "file_history",
      arguments: { path: "src/limits.ts", repository: "demo/lib", limit: 5 },
    },
  })
})

it("says when no pull request changed a file", async () => {
  reply({
    structuredContent: {
      pullRequests: [],
      noHistory: 'No pull request in ctxpipe changed "a.ts".',
    },
  })
  expect((await run("history", "a.ts")).stdout).toBe(
    'No pull request in ctxpipe changed "a.ts".',
  )
})

it("sends an API key only to an origin that the command names", async () => {
  const requests: Request[] = []
  server.use(
    http.post("https://app.ctxpipe.ai/mcp", ({ request }) => {
      requests.push(request)
      return HttpResponse.json({})
    }),
  )
  const err = vi.spyOn(console, "error").mockImplementation(() => undefined)
  await runCli(["workspaces", "--json"])
  expect(requests).toEqual([])
  expect(JSON.parse(String(err.mock.calls[0]?.[0]))).toMatchObject({
    error: {
      code: "base_url_required",
      message: expect.stringContaining("https://app.ctxpipe.ai"),
    },
  })
  expect(process.exitCode).toBe(1)
})

it("keeps machine-readable failures off stdout and reports if a retry can help", async () => {
  const error = {
    code: "workspace_not_ready",
    message: "Indexing",
    retryable: true,
  }
  reply({ isError: true, _meta: { "ai.ctxpipe/error": error } })
  const result = await run("search", "example", "--json")
  expect(result.stdout).toBe("")
  expect(JSON.parse(result.stderr)).toEqual({ error })
  expect(process.exitCode).toBe(1)
})

it("does not follow a redirect or print the key", async () => {
  const leaked: string[] = []
  server.use(
    http.post(`${origin}/mcp`, () =>
      HttpResponse.redirect("https://other.test/mcp", 307),
    ),
    http.post("https://other.test/mcp", ({ request }) => {
      leaked.push(request.url)
      return HttpResponse.json({})
    }),
  )
  const result = await run("workspaces")
  expect(leaked).toEqual([])
  expect(result.stderr).toMatch(/redirect/i)
  expect(result.stderr).not.toContain(key)
  expect(process.exitCode).toBe(1)
})

it("rejects insecure origins before it sends a request", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => undefined)
  await runCli(["ls", "--base-url", "http://remote.test"])
  expect(err).toHaveBeenCalledWith(expect.stringContaining("HTTPS"))
  expect(process.exitCode).toBe(1)
})

it("reports an expired credential without printing the HTTP body", async () => {
  server.use(
    http.post(`${origin}/mcp`, () => new HttpResponse(key, { status: 401 })),
  )
  const result = await run("workspaces")
  expect(result.stderr).toContain("401")
  expect(result.stderr).toContain("CTXPIPE_API_KEY")
  expect(result.stderr).not.toContain(key)
  expect(process.exitCode).toBe(1)
})

it("shows later pages of repositories without the Workspace header", async () => {
  reply({
    structuredContent: {
      org: "example",
      workspace: "store",
      repositories: ["demo/lib"],
    },
  })
  expect(
    (await run("workspaces", "--workspace", "store", "--cursor", "next"))
      .stdout,
  ).toContain("demo/lib")
})

it.each([[], ["--json"]])(
  "redacts credentials from tool failures %s",
  async (...flags) => {
    reply({
      isError: true,
      _meta: { "ai.ctxpipe/error": { code: "failed", message: `key ${key}` } },
    })
    const result = await run("workspaces", ...flags)
    expect(result.stderr).toContain("failed")
    expect(result.stderr).not.toContain(key)
  },
)

it("rejects a malformed header before fetch", async () => {
  vi.stubEnv("CTXPIPE_API_KEY", `${key}\nextra`)
  const requests = reply({})
  const result = await run("workspaces", "--json")
  expect(result.stderr).not.toContain(key)
  expect(result.stderr).toContain("invalid_credential")
  expect(requests).toHaveLength(0)
})

it("explains a transport failure without echoing the request", async () => {
  server.use(http.post(`${origin}/mcp`, () => HttpResponse.error()))
  const result = await run("search", "why?", "--json")
  expect(JSON.parse(result.stderr)).toMatchObject({
    error: { retryable: true, message: expect.stringContaining("--base-url") },
  })
})

it("rejects named HTTP origins even when the name ends in localhost", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => undefined)
  server.use(
    http.post("http://untrusted.localhost/mcp", () => HttpResponse.error()),
  )
  await runCli(["ls", "--base-url", "http://untrusted.localhost"])
  expect(err).toHaveBeenCalledWith(expect.stringContaining("HTTPS"))
})

it("treats option-like refs after the separator as data", async () => {
  const requests = reply({ structuredContent: { files: [] } })
  vi.spyOn(console, "log").mockImplementation(() => undefined)
  await runCli([
    "read",
    "--base-url",
    origin,
    "--json",
    "--",
    "ok.md",
    "--base-url=https://other.test",
  ])
  expect(await requests[0]?.json()).toMatchObject({
    params: { arguments: { refs: ["ok.md", "--base-url=https://other.test"] } },
  })
})

it.each([[], ["--json"]])(
  "redacts a key from per-file failures in a successful batch %s",
  async (...flags) => {
    reply({
      structuredContent: {
        files: [
          { ref: "a.md", content: "Decision text" },
          {
            ref: "b.md",
            error: { code: "missing", message: `Could not open ${key}` },
          },
        ],
      },
    })
    const result = await run("read", "a.md", "b.md", ...flags)
    expect(result.stdout).toContain("Decision text")
    expect(result.stdout).toContain("missing")
    expect(result.stdout).toContain("[redacted]")
    expect(result.stdout).not.toContain(key)
    if (flags.length) expect(JSON.parse(result.stdout).files).toHaveLength(2)
  },
)

it.each(["", "  "])(
  "refuses a blank API key without opening the keychain",
  async (value) => {
    vi.stubEnv("CTXPIPE_API_KEY", value)
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined)
    let accessed = false
    await runCli(["workspaces", "--json"], () => {
      accessed = true
      throw new Error("Unexpected keychain access")
    })
    expect(accessed).toBe(false)
    expect(err).toHaveBeenCalledWith(
      expect.stringContaining("invalid_credential"),
    )
    expect(process.exitCode).toBe(1)
  },
)

it("redacts nested property names as well as values without breaking JSON", async () => {
  const token = 'demo"key'
  vi.stubEnv("CTXPIPE_API_KEY", token)
  reply({
    structuredContent: { units: { [`unit-${token}`]: [{ label: token }] } },
  })
  const result = await run("workspaces", "--json")
  expect(JSON.parse(result.stdout)).toEqual({
    units: { "unit-[redacted]": [{ label: "[redacted]" }] },
  })
})
