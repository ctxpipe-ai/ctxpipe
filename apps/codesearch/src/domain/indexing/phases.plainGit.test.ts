import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import type { CheckedPlainGitRemote } from "../../../../../shared/plain-git.js"
import type { Db } from "../../db/client.js"
import {
  bareRepository,
  type GitHttpRequest,
  git,
  redirectToDotGit,
  startGitHttpServer,
} from "../../test/gitHttpServer.js"
import { usePlainGitLimits } from "../../utils/git.js"
import { phaseCloneCheckout } from "./phases.js"

/*
 * Codesearch reads a repository with no GitHub token only through the plain
 * git remote that the backend checked (CTX-815), with real git against a
 * real local Git HTTP server.
 */

let root: string
let headSha: string
let server: Awaited<ReturnType<typeof startGitHttpServer>>
let elsewhere: Server
const elsewhereRequests: string[] = []

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "codesearch-plain-git-"))
  const repos = join(root, "repos")
  headSha = await bareRepository(repos, "team/app.git", { "a.txt": "one\n" })
  await bareRepository(repos, "team/large.git", {
    "large.bin": randomBytes(1024 * 1024),
  })
  // The target of a redirect: an internal service that git must not reach.
  elsewhere = createServer((request, response) => {
    elsewhereRequests.push(request.url ?? "")
    response.writeHead(404)
    response.end()
  })
  await new Promise<void>((resolve) =>
    elsewhere.listen(0, "127.0.0.1", resolve),
  )
  const elsewherePort = (elsewhere.address() as AddressInfo).port
  server = await startGitHttpServer(repos, (request, response) => {
    if (redirectToDotGit("/team/app", request, response)) return true
    // A path with no `.git` that redirects to another address.
    if (request.url?.startsWith("/team/gone/")) {
      response.writeHead(302, {
        location: `http://127.0.0.1:${elsewherePort}${request.url}`,
      })
      response.end()
      return true
    }
    if (request.url?.startsWith("/team/moved.git/")) {
      response.writeHead(302, {
        location: `http://127.0.0.1:${elsewherePort}${request.url.replace("/team/moved.git/", "/team/app.git/")}`,
      })
      response.end()
      return true
    }
    // The refs come at once; the pack never comes.
    if (
      request.url?.startsWith("/team/slow.git/") &&
      request.method === "POST"
    ) {
      response.writeHead(200, {
        "content-type": "application/x-git-upload-pack-result",
      })
      response.flushHeaders()
      return true
    }
    if (request.url?.startsWith("/team/slow.git/")) {
      request.url = request.url.replace("/team/slow.git/", "/team/app.git/")
      return false
    }
    return false
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

afterAll(async () => {
  await server?.stop()
  await new Promise((resolve) => elsewhere?.close(resolve))
  await rm(root, { recursive: true, force: true })
})

function checked(
  path: string,
  overrides: Partial<CheckedPlainGitRemote> = {},
): CheckedPlainGitRemote {
  return {
    url: `http://127.0.0.1:${server.port}${path}`,
    http: true,
    ...overrides,
  }
}

function context(
  name: string,
  input: { repoGitUrl: string; plainGit?: CheckedPlainGitRemote },
) {
  return {
    // Step writes are best-effort; an unusable database only drops them.
    db: {} as Db,
    orgId: "org_test",
    repoId: "repo_test",
    checkoutKey: "main",
    clonePath: join(root, "clones", name),
    sharedClonePath: join(root, "shared", name),
    scipIndexPath: join(root, "scip"),
    zoektRepoId: 1,
    zoektName: "plain-git.invalid/team/app",
    repoName: "team/app",
    repoUrl: "http://plain-git.invalid/team/app",
    ...input,
  }
}

function since(before: number): GitHttpRequest[] {
  return server.requests.slice(before)
}

/** The processes whose argv holds `text` (git and its HTTP helper). */
async function processesWith(text: string): Promise<string[]> {
  const found: string[] = []
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue
    const argv = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")
    if (argv.includes(text)) found.push(argv.replaceAll("\0", " "))
  }
  return found
}

describe("phaseCloneCheckout of a plain git repository", () => {
  it("clones the checked URL, not the stored URL, with no global config", async () => {
    // A global git config of the codesearch process with a proxy: a plain
    // git read does not use it.
    const config = join(root, "gitconfig")
    await writeFile(config, "[http]\n\tproxy = http://127.0.0.1:1\n")
    vi.stubEnv("GIT_CONFIG_GLOBAL", config)
    const before = server.requests.length
    const result = await phaseCloneCheckout(
      context("checked", {
        // The stored row: another scheme and host than the checked URL.
        repoGitUrl: "ssh://git@plain-git.invalid/team/app.git",
        plainGit: checked("/team/app.git"),
      }),
      {},
    )
    expect(result.targetHash).toBe(headSha)
    expect(
      await git(
        ["remote", "get-url", "origin"],
        join(root, "clones", "checked"),
      ),
    ).toBe(`http://127.0.0.1:${server.port}/team/app.git`)
    expect(since(before).every((r) => r.url.startsWith("/team/app.git/"))).toBe(
      true,
    )
  })

  it("follows no redirect to another address", async () => {
    const before = elsewhereRequests.length
    await expect(
      phaseCloneCheckout(
        context("moved", {
          repoGitUrl: `http://127.0.0.1:${server.port}/team/moved.git`,
          plainGit: checked("/team/moved.git"),
        }),
        {},
      ),
    ).rejects.toThrow(/302/)
    expect(elsewhereRequests.slice(before)).toEqual([])
  })

  it("reads the URL with `.git` once when the URL with no `.git` redirects", async () => {
    const before = server.requests.length
    const result = await phaseCloneCheckout(
      context("no-suffix", {
        repoGitUrl: "https://plain-git.invalid/team/app",
        plainGit: checked("/team/app"),
      }),
      {},
    )
    expect(result.targetHash).toBe(headSha)
    expect(
      await git(
        ["remote", "get-url", "origin"],
        join(root, "clones", "no-suffix"),
      ),
    ).toBe(`http://127.0.0.1:${server.port}/team/app.git`)
    // One redirect, then only the URL with `.git`.
    const paths = since(before).map((r) => r.url)
    expect(paths.filter((url) => url.startsWith("/team/app/"))).toHaveLength(1)
    expect(
      paths.every(
        (url) =>
          url.startsWith("/team/app/") || url.startsWith("/team/app.git/"),
      ),
    ).toBe(true)
  })

  it("follows no redirect to another address from a URL with no `.git`", async () => {
    const before = elsewhereRequests.length
    const requests = server.requests.length
    await expect(
      phaseCloneCheckout(
        context("gone", {
          repoGitUrl: "https://plain-git.invalid/team/gone",
          plainGit: checked("/team/gone"),
        }),
        {},
      ),
    ).rejects.toThrow(/team\/gone\.git\/' not found/)
    expect(elsewhereRequests.slice(before)).toEqual([])
    // The URL with no `.git` once, then the same host with `.git` once.
    expect(since(requests).map((r) => r.url.split("/info/")[0])).toEqual([
      "/team/gone",
      "/team/gone.git",
    ])
  })

  it.each([
    ["file://", (dir: string) => `file://${dir}/repos/team/app.git`],
    ["a local path", (dir: string) => `${dir}/repos/team/app.git`],
    ["ssh", () => "ssh://git@127.0.0.1:1/team/app.git"],
    ["git://", () => "git://127.0.0.1:1/team/app.git"],
    ["an http URL with no checked remote", () => "http://127.0.0.1:1/x.git"],
  ])(
    "does not read a stored %s URL that has no token and no checked remote",
    async (_name, url) => {
      const clonePath = join(
        root,
        "clones",
        `stored-${_name.replace(/\W/g, "")}`,
      )
      await expect(
        phaseCloneCheckout(
          {
            ...context("unused", { repoGitUrl: url(root) }),
            clonePath,
            sharedClonePath: `${clonePath}-shared.git`,
          },
          {},
        ),
      ).rejects.toThrow(/only with a GitHub token or with a plain git remote/)
    },
  )

  it.each([
    ["file://", (dir: string) => `file://${dir}/repos/team/app.git`],
    ["ssh", () => "ssh://git@127.0.0.1/team/app.git"],
    ["git://", () => "git://127.0.0.1/team/app.git"],
  ])("refuses a checked remote with a %s URL", async (_name, url) => {
    await expect(
      phaseCloneCheckout(
        context("scheme", {
          repoGitUrl: url(root),
          plainGit: checked("/x", { url: url(root) }),
        }),
        {},
      ),
    ).rejects.toThrow(/ssh, git:\/\/ and file:\/\/ are not supported/)
  })

  it("refuses http when the policy of the check does not allow it", async () => {
    await expect(
      phaseCloneCheckout(
        context("hosted-http", {
          repoGitUrl: "http://plain-git.invalid/team/app.git",
          plainGit: checked("/team/app.git", { http: false }),
        }),
        {},
      ),
    ).rejects.toThrow(/https:\/\/ URL/)
  })

  it("stops a host that does not send the pack in time", async () => {
    const restore = usePlainGitLimits({ timeoutMs: 3_000 })
    const started = Date.now()
    try {
      await expect(
        phaseCloneCheckout(
          context("slow", {
            repoGitUrl: "http://plain-git.invalid/team/slow.git",
            plainGit: checked("/team/slow.git"),
          }),
          {},
        ),
      ).rejects.toThrow(/did not finish in 3000 ms/)
    } finally {
      restore()
    }
    expect(Date.now() - started).toBeLessThan(20_000)
  }, 30_000)

  // The caller of a clone of a large repository can go away (CTX-1985).
  it("stops git and its helper when the caller is gone, and keeps no part of the clone", async () => {
    const ctx = context("abandoned", {
      repoGitUrl: "http://plain-git.invalid/team/slow.git",
      plainGit: checked("/team/slow.git"),
    })
    const before = server.requests.length
    const stop = new AbortController()
    const started = Date.now()
    const clone = phaseCloneCheckout(ctx, {}, stop.signal)
    // git asked for the pack, which never comes.
    await vi.waitFor(
      () =>
        expect(
          since(before).some(
            (r) => r.method === "POST" && r.url.startsWith("/team/slow.git/"),
          ),
        ).toBe(true),
      { timeout: 10_000 },
    )
    expect(await processesWith("/team/slow.git")).not.toEqual([])
    stop.abort(new Error("The caller is gone"))
    await expect(clone).rejects.toThrow("The caller is gone")
    expect(Date.now() - started).toBeLessThan(20_000)
    await vi.waitFor(async () =>
      expect(await processesWith("/team/slow.git")).toEqual([]),
    )
    expect(existsSync(ctx.sharedClonePath)).toBe(false)
  }, 30_000)

  it("stops a pack that is larger than the size limit", async () => {
    const restore = usePlainGitLimits({ maxFileBytes: 64 * 1024 })
    try {
      await expect(
        phaseCloneCheckout(
          context("large", {
            repoGitUrl: "http://plain-git.invalid/team/large.git",
            plainGit: checked("/team/large.git"),
          }),
          {},
        ),
      ).rejects.toThrow()
    } finally {
      restore()
    }
    // The same repository clones with the default limit.
    const result = await phaseCloneCheckout(
      context("large-ok", {
        repoGitUrl: "http://plain-git.invalid/team/large.git",
        plainGit: checked("/team/large.git"),
      }),
      {},
    )
    expect(result.targetHash).toMatch(/^[0-9a-f]{40}$/)
  }, 30_000)
})
