import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { eq, sql } from "drizzle-orm"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { parseEnv } from "../../config/env.js"
import { initDb, withOrgDbContext } from "../../db/client.js"
import { connections } from "../../db/schema/connections.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { projectWorkspaceSources } from "../../domain/workspace-sources/project.js"
import { resumeConnectionSources } from "../../domain/workspace-sources/resume-sources.js"
import { gitBlobSha } from "../../domain/workspace-sources/stamp-sources.js"
import {
  syncConnectionSources,
  type WorkspaceSliceWrite,
  cleanupRemovedSources,
} from "../../domain/workspace-sources/sync.js"
import { encryptConnectionSecret } from "../../lib/connection-secrets.js"
import {
  getBitbucketConnectionConfig,
  takeBitbucketRequest,
} from "../../models/bitbucket-connector.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { createLogger, withLogger } from "../../observability/logger.js"
import { bitbucketApi } from "../../test/bitbucket-api.js"
import { githubCoverage } from "../../test/github-coverage.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { usePlainGitNetwork } from "../git/plain-git-remote.js"
import type { BitbucketSourceEvent } from "./source-event.js"
import { bitbucketSourceAdapter } from "./workspace-source-adapter.js"

const { fake, handlers } = bitbucketApi()
const github = githubCoverage()
useMswServer(...handlers, ...github.handlers)

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
let env: ReturnType<typeof parseEnv>
let remote: string
let commits: string[]
let restoreNetwork: () => void

const WEB = "bitbucket/pull-requests/acme/web/"
const API = "bitbucket/pull-requests/acme/api/"

/** A time `days` before now: the reads compare it with the clock. */
const daysAgo = (days: number) =>
  new Date(Date.now() - days * 24 * 60 * 60 * 1000)
    .toISOString()
    .replace("Z", "000+00:00")

const git = (...args: string[]) =>
  execFileSync("git", ["-C", remote, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GIT_AUTHOR_NAME: "Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
    } as unknown as NodeJS.ProcessEnv,
  }).trim()

beforeAll(async () => {
  seed = await seedSourcesOrg("bitbucket_sources")
  env = parseEnv(process.env)
  remote = mkdtempSync(join(tmpdir(), "bitbucket-remote-"))
  git("init", "-q", "-b", "main")
  git("config", "uploadpack.allowFilter", "true")
  commits = ["README.md", "src/cart.ts", "src/total.ts"].map((name) => {
    execFileSync("mkdir", ["-p", join(remote, "src")])
    writeFileSync(join(remote, name), name)
    git("add", "-A")
    git("commit", "-q", "-m", name)
    return git("rev-parse", "--short=12", "HEAD")
  })
  restoreNetwork = usePlainGitNetwork({
    lookup: async () => [{ address: "104.192.142.24" }],
    gitConfig: [
      [`url.${remote}.insteadOf`, "https://bitbucket.org/acme/web.git"],
      ["protocol.file.allow", "always"],
    ],
  })
})
afterAll(async () => {
  restoreNetwork?.()
  if (remote) rmSync(remote, { recursive: true, force: true })
  await seed?.cleanup()
})
beforeEach(() => {
  fake.repositories = new Map([
    ["acme/web", []],
    ["acme/api", []],
  ])
  fake.tokens = new Map([["token-1", ["acme/web", "acme/api"]]])
})
afterEach(() => {
  fake.left = Number.POSITIVE_INFINITY
  fake.nearLimit = false
  fake.broken.clear()
  fake.endless.clear()
  fake.failure = undefined
  fake.requests.length = 0
})

const addConnection = (token = "token-1") =>
  seed.addConnection("bitbucket", {
    repository: "acme/web",
    accessTokenEnc: encryptConnectionSecret(token, env),
    status: "installed",
  })

async function addSource(
  connectionId: string,
  slug: string,
  repositories: string[],
) {
  const workspaceId = await seed.addWorkspace(slug)
  await seed.coverWorkspaceRepository(workspaceId)
  await replaceWorkspaceSourceRows({
    orgId: seed.orgId,
    workspaceId,
    revision: "a".repeat(40),
    rows: [
      {
        sourceKey: slug,
        provider: "bitbucket",
        connectionId,
        scope: { repositories },
        status: "ok",
        statusDetail: null,
      },
    ],
  })
  return workspaceId
}

/** The Workspace trees of the test: a write goes in, as after its merge. */
class Trees {
  readonly byWorkspace = new Map<string, Map<string, string>>()
  writes: WorkspaceSliceWrite[] = []
  /** The next write fails, or the writer drops it. */
  next: "crash" | "drop" | undefined
  tree(id: string) {
    const tree = this.byWorkspace.get(id) ?? new Map<string, string>()
    this.byWorkspace.set(id, tree)
    return tree
  }
  async sync(connectionId: string, event?: BitbucketSourceEvent) {
    this.writes = []
    fake.requests.length = 0
    return withLogger(createLogger({ test: "bitbucket-sources" }), () =>
      syncConnectionSources({
        orgId: seed.orgId,
        connectionId,
        env,
        adapter: bitbucketSourceAdapter,
        event,
        readExisting: async (id) =>
          [...this.tree(id)].map(([path, content]) => ({
            path,
            sha: gitBlobSha(content),
          })),
        write: async (write) => {
          const { next } = this
          this.next = undefined
          if (next === "crash") throw new Error("The worker stopped")
          if (next === "drop") return { dropped: true }
          this.writes.push(write)
          const tree = this.tree(write.workspaceId)
          for (const file of write.files) tree.set(file.path, file.content)
          for (const path of write.deletePaths ?? []) tree.delete(path)
          return {}
        },
      }),
    )
  }
}

const status = async (connectionId: string, repositories: string[]) =>
  bitbucketSourceAdapter.syncStatus?.({
    orgId: seed.orgId,
    connectionId,
    scope: { repositories },
  })

/** `count` merged pull requests, the first one changed last. */
const pullRequests = (count: number, options: { commented?: true } = {}) =>
  Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    updatedAt: daysAgo(10 + index / 100),
    comments: options.commented ? [{ body: "Looks good" }] : [],
  }))

const commentReads = () =>
  fake.requests.filter((request) => request.startsWith("comments"))

describe("the first import", () => {
  it("writes merged and declined pull requests with their published comments and the changed files of git", async () => {
    fake.repositories.set("acme/web", [
      {
        id: 3,
        updatedAt: daysAgo(3),
        base: commits[0],
        merge: commits[2],
        comments: [
          {
            body: "Round the total",
            inline: { path: "src/cart.ts", from: null, to: 4 },
          },
          { body: "Not published", pending: true },
          { body: "Taken back", deleted: true },
        ],
      },
      {
        id: 2,
        state: "DECLINED",
        updatedAt: daysAgo(4),
        reason: "Not needed",
        base: commits[0],
        source: commits[1],
      },
      { id: 4, state: "OPEN", updatedAt: daysAgo(1), description: "Open text" },
      { id: 5, draft: true, updatedAt: daysAgo(1), description: "Draft text" },
      { id: 6, state: "SUPERSEDED", updatedAt: daysAgo(1) },
    ])
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-first", ["Acme/web"])
    const trees = new Trees()
    await trees.sync(connectionId)
    const tree = trees.tree(workspaceId)
    expect([...tree.keys()].sort()).toEqual([`${WEB}2.md`, `${WEB}3.md`])
    const merged = tree.get(`${WEB}3.md`)
    expect(merged).toContain("files:\n  - src/cart.ts\n  - src/total.ts\n")
    expect(merged).toContain("`src/cart.ts:4`\n\nRound the total")
    expect(merged).not.toMatch(/Not published|Taken back/)
    expect(tree.get(`${WEB}2.md`)).toContain("Not needed")
    expect(tree.get(`${WEB}2.md`)).toContain("files:\n  - src/cart.ts\n")
    // One list page, and comments only where there are some.
    expect(fake.requests).toEqual(["list acme/web 1", "comments acme/web 3"])
    expect(await status(connectionId, ["acme/web"])).toBeNull()
    // The history of git leaves no folder.
    expect(
      readdirSync(tmpdir()).filter((name) =>
        name.startsWith("ctxpipe-bitbucket-history-"),
      ),
    ).toEqual([])
  })

  it("reads the changed files of a fork with one request, and says when no one gives them", async () => {
    const base = commits[0] ?? ""
    fake.diffstats.set(`aaaaaaaaaaaa..${base}`, ["src/fork.ts"])
    fake.repositories.set("acme/web", [
      {
        id: 1,
        state: "DECLINED",
        updatedAt: daysAgo(1),
        base,
        source: "aaaaaaaaaaaa",
      },
      {
        id: 2,
        state: "DECLINED",
        updatedAt: daysAgo(2),
        base,
        source: "bbbbbbbbbbbb",
      },
    ])
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-fork", ["acme/web"])
    const trees = new Trees()
    await trees.sync(connectionId)
    expect(fake.requests).toEqual([
      "list acme/web 1",
      `diffstat acme/web aaaaaaaaaaaa..${base}`,
      `diffstat acme/web bbbbbbbbbbbb..${base}`,
    ])
    const tree = trees.tree(workspaceId)
    expect(tree.get(`${WEB}1.md`)).toContain("files:\n  - src/fork.ts\n")
    expect(tree.get(`${WEB}2.md`)).toContain(
      "The list of changed files is not available",
    )
  })

  it("stops at the limit before the changed files of a fork, and reads them in the next sync", async () => {
    const base = commits[0] ?? ""
    fake.diffstats.set(`cccccccccccc..${base}`, ["src/later.ts"])
    fake.repositories.set("acme/web", [
      {
        id: 1,
        state: "DECLINED",
        updatedAt: daysAgo(1),
        base,
        source: "cccccccccccc",
      },
    ])
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-fork-stop", [
      "acme/web",
    ])
    const trees = new Trees()
    const tree = trees.tree(workspaceId)
    fake.left = 1
    expect(await trees.sync(connectionId)).toMatchObject({
      continueLater: true,
    })
    // No file without its paths: the next sync writes the first one.
    expect(tree.size).toBe(0)
    expect(await status(connectionId, ["acme/web"])).toMatchObject({
      detail: expect.stringContaining("are not read yet"),
    })
    fake.left = Number.POSITIVE_INFINITY
    await trees.sync(connectionId)
    expect(tree.get(`${WEB}1.md`)).toContain("files:\n  - src/later.ts\n")
    expect(await status(connectionId, ["acme/web"])).toBeNull()
  })

  it("keeps at most 8 MiB of the comments of a pull request, and stops at 64 MiB for one sync", async () => {
    const body = "x".repeat(1024 * 1024)
    fake.repositories.set(
      "acme/api",
      Array.from({ length: 10 }, (_, index) => ({
        id: index + 1,
        updatedAt: daysAgo(10 + index),
        comments: [
          { body: "The oldest one" },
          ...Array.from({ length: 8 }, () => ({ body })),
        ],
      })),
    )
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-long", ["acme/api"])
    const trees = new Trees()
    const tree = trees.tree(workspaceId)
    expect(await trees.sync(connectionId)).toMatchObject({
      continueLater: true,
    })
    expect(tree.size).toBe(6)
    expect(tree.get(`${API}1.md`)).toContain("Older comments are not mirrored")
    expect(tree.get(`${API}1.md`)).not.toContain("The oldest one")
    expect(await status(connectionId, ["acme/api"])).toMatchObject({
      detail: expect.stringContaining("6 of 10"),
    })
    expect((await trees.sync(connectionId)).continueLater).toBeUndefined()
    expect(tree.size).toBe(10)
  })

  it("counts the decline reasons of the pull requests that wait, so that the lists stop at half of the 64 MiB", async () => {
    const names = Array.from({ length: 5 }, (_, index) => `acme/long-${index}`)
    fake.tokens.set("token-1", names)
    for (const name of names)
      fake.repositories.set(name, [
        {
          id: 1,
          updatedAt: daysAgo(10),
          state: "DECLINED",
          reason: "x".repeat(9 * 1024 * 1024),
        },
      ])
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-reasons", names)
    const trees = new Trees()
    expect(await trees.sync(connectionId)).toMatchObject({
      continueLater: true,
    })
    expect(trees.tree(workspaceId).size).toBe(4)
    expect((await trees.sync(connectionId)).continueLater).toBeUndefined()
    expect(trees.tree(workspaceId).size).toBe(5)
  })

  it("needs 205 requests for 200 pull requests, reads no older one, and then one request a day", async () => {
    fake.repositories.set("acme/api", pullRequests(230, { commented: true }))
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-budget", ["acme/api"])
    const trees = new Trees()
    await trees.sync(connectionId)
    expect(trees.tree(workspaceId).size).toBe(200)
    expect(fake.requests).toHaveLength(205)
    await trees.sync(connectionId)
    expect(fake.requests).toEqual(["changes acme/api 1"])
    expect(trees.writes).toEqual([])
  })

  it("reads all pages of the comments, so that deleted ones hide no other", async () => {
    fake.repositories.set("acme/api", [
      {
        id: 1,
        updatedAt: daysAgo(3),
        comments: [
          { body: "The first thought" },
          ...Array.from({ length: 100 }, () => ({
            body: "Taken back",
            deleted: true,
          })),
        ],
      },
    ])
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-pages", ["acme/api"])
    const trees = new Trees()
    await trees.sync(connectionId)
    expect(commentReads()).toEqual([
      "comments acme/api 1",
      "comments acme/api 1 2",
    ])
    const file = trees.tree(workspaceId).get(`${API}1.md`)
    expect(file).toContain("The first thought")
    expect(file).not.toContain("Taken back")
  })

  it("reads the newest 2,000 published comments, and counts no deleted one", async () => {
    const texts = (count: number, body: string, options = {}) =>
      Array.from({ length: count }, () => ({ body, ...options }))
    fake.repositories.set("acme/api", [
      {
        id: 1,
        updatedAt: daysAgo(3),
        comments: [
          { body: "The first thought" },
          ...texts(2100, "Taken back", { deleted: true }),
        ],
      },
      {
        id: 2,
        updatedAt: daysAgo(4),
        comments: [
          { body: "Too old" },
          { body: "The oldest one to keep" },
          ...texts(1999, "Looks good"),
          ...texts(50, "Taken back", { deleted: true }),
        ],
      },
    ])
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-many", ["acme/api"])
    const trees = new Trees()
    await trees.sync(connectionId)
    const tree = trees.tree(workspaceId)
    expect(tree.get(`${API}1.md`)).toContain("The first thought")
    expect(tree.get(`${API}2.md`)).toContain("The oldest one to keep")
    expect(tree.get(`${API}2.md`)).not.toContain("Too old")
  })

  it("reads an empty repository as complete", async () => {
    const connectionId = await addConnection()
    await addSource(connectionId, "bb-empty", ["acme/api"])
    const trees = new Trees()
    expect((await trees.sync(connectionId)).continueLater).toBeUndefined()
    expect(trees.writes).toEqual([])
    expect(await status(connectionId, ["acme/api"])).toBeNull()
  })
})

describe("the request limit", () => {
  it("is one limit for all sources, Workspaces and webhook reads of a connection, and gives parallel syncs no more", async () => {
    const connectionId = await addConnection()
    const other = await addConnection()
    // 595 requests in the last hour, and more of them before it.
    const minutesAgo = (minutes: number) =>
      new Date(Date.now() - minutes * 60_000).toISOString()
    await withOrgDbContext(seed.orgId, (db) =>
      db
        .update(connections)
        .set({
          config: sql`${connections.config} || ${JSON.stringify({
            requests: [
              { at: minutesAgo(61), count: 300 },
              { at: minutesAgo(59), count: 595 },
            ],
          })}::jsonb`,
        })
        .where(eq(connections.id, connectionId)),
    )
    const take = (id: string) =>
      takeBitbucketRequest({ orgId: seed.orgId, connectionId: id })
    const taken = await Promise.all(
      Array.from({ length: 10 }, () => take(connectionId)),
    )
    expect(taken.filter(Boolean)).toHaveLength(5)
    expect(await take(other)).toBe(true)
    // The check of the access uses the same hour.
    await expect(
      bitbucketSourceAdapter.checkAccess?.({
        orgId: seed.orgId,
        connectionId,
        scope: { repositories: ["globex/one", "globex/two"] },
        env,
      }),
    ).resolves.toContain("cannot read")

    // Two sources of the first connection, in two Workspaces, and a webhook.
    fake.repositories.set("acme/web", pullRequests(1))
    fake.repositories.set("acme/api", pullRequests(1))
    await addSource(connectionId, "bb-shared-a", ["acme/web"])
    await addSource(connectionId, "bb-shared-b", ["acme/api"])
    const trees = new Trees()
    expect(await trees.sync(connectionId)).toMatchObject({
      continueLater: true,
    })
    expect(
      await trees.sync(connectionId, {
        changes: [{ repository: "acme/api", id: 1 }],
      }),
    ).toMatchObject({ continueLater: true })
    expect(fake.requests).toEqual([])
    expect(trees.writes).toEqual([])
  })

  it("reads the last changed pull requests of all repositories first, keeps them after a stop, and goes on where it stopped", async () => {
    // The two repositories have their changes at the same days.
    fake.repositories.set("acme/web", pullRequests(60, { commented: true }))
    fake.repositories.set("acme/api", pullRequests(60, { commented: true }))
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-order", [
      "acme/web",
      "acme/api",
    ])
    const trees = new Trees()
    // The first list of each one, and then the comments of 20 pull requests.
    fake.left = 22
    expect(await trees.sync(connectionId)).toMatchObject({
      continueLater: true,
    })
    const tree = trees.tree(workspaceId)
    const ids = (root: string) =>
      [...tree.keys()]
        .filter((path) => path.startsWith(root))
        .map((path) => Number(path.slice(root.length, -3)))
        .sort((a, b) => a - b)
    const newest = Array.from({ length: 10 }, (_, index) => index + 1)
    expect(ids(WEB)).toEqual(newest)
    expect(ids(API)).toEqual(newest)
    expect(await status(connectionId, ["acme/web", "acme/api"])).toMatchObject({
      status: "ok",
      detail: expect.stringContaining(
        "The first import is not complete: 20 of 120 pull requests are read.",
      ),
    })

    fake.left = Number.POSITIVE_INFINITY
    expect((await trees.sync(connectionId)).continueLater).toBeUndefined()
    // Not one comments request for a pull request that the first part read.
    expect(commentReads()).toHaveLength(100)
    expect(tree.size).toBe(120)
    expect(await status(connectionId, ["acme/web", "acme/api"])).toBeNull()
  })

  it("reads each one time when many changed at the same time and the import stops between them", async () => {
    const updatedAt = daysAgo(10)
    fake.repositories.set(
      "acme/api",
      pullRequests(120, { commented: true }).map((item) => ({
        ...item,
        updatedAt,
      })),
    )
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-equal", ["acme/api"])
    const trees = new Trees()
    const reads: string[] = []
    // Each part has 30 requests, and the last part has less to read.
    for (let part = 0; part < 5; part += 1) {
      fake.left = 30
      await trees.sync(connectionId)
      reads.push(...commentReads().slice(0, 30))
      if (fake.left > 0) break
    }
    expect(trees.tree(workspaceId).size).toBe(120)
    expect(await status(connectionId, ["acme/api"])).toBeNull()
    expect(new Set(reads).size).toBe(120)
  })

  it("stops when Bitbucket says that the limit is near", async () => {
    fake.repositories.set("acme/api", pullRequests(3, { commented: true }))
    fake.nearLimit = true
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-near", ["acme/api"])
    const trees = new Trees()
    expect(await trees.sync(connectionId)).toMatchObject({
      continueLater: true,
    })
    expect(fake.requests).toEqual(["list acme/api 1"])
    expect(trees.tree(workspaceId).size).toBe(0)
    expect(await status(connectionId, ["acme/api"])).toMatchObject({
      detail: expect.stringContaining("0 of 3 pull requests"),
    })
  })

  it("deletes no file and tells that a repository waits when the hour ends before its list", async () => {
    fake.repositories.set("acme/web", pullRequests(1))
    fake.repositories.set("acme/api", pullRequests(1))
    fake.left = 1
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-wait", [
      "acme/web",
      "acme/api",
    ])
    const trees = new Trees()
    trees.tree(workspaceId).set(`${API}1.md`, "old")
    await trees.sync(connectionId)
    expect(trees.tree(workspaceId).get(`${API}1.md`)).toBe("old")
    expect(await status(connectionId, ["acme/web", "acme/api"])).toMatchObject({
      status: "ok",
      detail: expect.stringContaining("1 repository waits."),
    })
  })
})

describe("a list with no end", () => {
  it("stops the comments of one pull request after 100 pages, reads all others first, and tries it again", async () => {
    fake.repositories.set("acme/web", [
      { id: 7, updatedAt: daysAgo(1), comments: [{ body: "One" }] },
      { id: 8, updatedAt: daysAgo(2), comments: [{ body: "Two" }] },
    ])
    fake.repositories.set("acme/api", pullRequests(3, { commented: true }))
    fake.endless.add(7)
    const names = ["acme/web", "acme/api"]
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-endless", names)
    const trees = new Trees()
    const tree = trees.tree(workspaceId)
    tree.set(`${WEB}7.md`, "old")
    await trees.sync(connectionId)
    expect(
      fake.requests.filter((name) => name.startsWith("comments acme/web 7")),
    ).toHaveLength(100)
    expect(tree.size).toBe(5)
    expect(tree.get(`${WEB}7.md`)).toBe("old")
    expect(await status(connectionId, names)).toMatchObject({
      detail: expect.stringContaining("are not read yet"),
    })

    // It fails again, after the new change of the other repository.
    const changed = { id: 9, updatedAt: daysAgo(0), comments: [{ body: "3" }] }
    fake.repositories.get("acme/api")?.push(changed)
    await trees.sync(connectionId)
    expect(tree.has(`${API}9.md`)).toBe(true)
    expect(fake.requests.indexOf("comments acme/api 9")).toBeLessThan(
      fake.requests.indexOf("comments acme/web 7"),
    )

    fake.endless.clear()
    await trees.sync(connectionId)
    expect(tree.get(`${WEB}7.md`)).toContain("One")
    expect(await status(connectionId, names)).toBeNull()
  })

  it("goes on after the pull request whose comments have no end, and holds no position there", async () => {
    fake.repositories.set("acme/api", pullRequests(5, { commented: true }))
    fake.endless.add(3)
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-endless-stop", [
      "acme/api",
    ])
    const trees = new Trees()
    const tree = trees.tree(workspaceId)
    // The list, two pull requests, 100 pages of the third one, and the fourth.
    fake.left = 104
    await trees.sync(connectionId)
    expect([...tree.keys()].sort()).toEqual(
      [1, 2, 4].map((id) => `${API}${id}.md`),
    )
    expect(await status(connectionId, ["acme/api"])).toMatchObject({
      detail: expect.stringContaining("4 of 5 pull requests are read"),
    })

    // The next sync starts at the fifth one. The third one comes last.
    fake.left = Number.POSITIVE_INFINITY
    await trees.sync(connectionId)
    expect(commentReads().slice(0, 2)).toEqual([
      "comments acme/api 5",
      "comments acme/api 3",
    ])
    expect(tree.has(`${API}5.md`)).toBe(true)
    expect(await status(connectionId, ["acme/api"])).toMatchObject({
      detail: expect.stringContaining("are not read yet"),
    })
  })

  it("stops the pull requests of one repository after 100 pages, keeps what it read, and reads the others", async () => {
    fake.repositories.set("acme/web", pullRequests(2))
    fake.repositories.set("acme/api", pullRequests(3))
    fake.endless.add("acme/web")
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-endless-list", [
      "acme/web",
      "acme/api",
    ])
    const trees = new Trees()
    const tree = trees.tree(workspaceId)
    const pages = (kind: string) =>
      fake.requests.filter((name) => name.startsWith(`${kind} acme/web`))
    await trees.sync(connectionId)
    expect(pages("list")).toHaveLength(100)
    expect(tree.size).toBe(5)
    expect(await status(connectionId, ["acme/web"])).toMatchObject({
      detail: expect.stringContaining("The first import is not complete: 2"),
    })
    expect(await status(connectionId, ["acme/api"])).toBeNull()

    // The saved position lets the next sync read a new change and an older one.
    fake.repositories
      .get("acme/web")
      ?.push(
        { id: 8, updatedAt: daysAgo(0) },
        { id: 9, updatedAt: daysAgo(20) },
      )
    await trees.sync(connectionId)
    expect(pages("changes")).toHaveLength(100)
    expect(pages("list")).toHaveLength(100)
    expect(
      trees.writes.flatMap(({ files }) => files).map(({ path }) => path),
    ).toEqual([`${WEB}8.md`, `${WEB}9.md`])
    expect(await status(connectionId, ["acme/web"])).toMatchObject({
      detail: expect.stringContaining("The first import is not complete: 3"),
    })

    fake.endless.clear()
    await trees.sync(connectionId)
    expect(await status(connectionId, ["acme/web"])).toBeNull()
  })
})

describe("later syncs", () => {
  it("continues a catch-up of many changes after a stop, a crash and a restart, and never shows it as complete", async () => {
    const items = pullRequests(230, { commented: true })
    fake.repositories.set("acme/api", items)
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-catch", ["acme/api"])
    const trees = new Trees()
    await trees.sync(connectionId)
    expect(trees.tree(workspaceId).size).toBe(200)
    expect(await status(connectionId, ["acme/api"])).toBeNull()

    // The last sync was three weeks ago, and each pull request changed since.
    await withOrgDbContext(seed.orgId, (db) =>
      db
        .update(connections)
        .set({
          config: sql`jsonb_set(${connections.config}, '{reads,acme/api,at}', ${JSON.stringify(daysAgo(21))}::jsonb)`,
        })
        .where(eq(connections.id, connectionId)),
    )
    items.forEach((item, index) => {
      item.updatedAt = daysAgo(3 + index / 100)
      item.comments = [{ body: "Changed later" }]
    })
    const changed = () =>
      [...trees.tree(workspaceId).values()].filter((text) =>
        text.includes("Changed later"),
      ).length
    const incomplete = {
      status: "ok",
      detail: expect.stringContaining("Some changed pull requests"),
    }

    fake.left = 100
    expect(await trees.sync(connectionId)).toMatchObject({
      continueLater: true,
    })
    // Bitbucket refuses the last request of each part.
    const first = commentReads().slice(0, -1)
    expect(changed()).toBe(first.length)
    expect(first.length).toBeGreaterThan(90)
    expect(await status(connectionId, ["acme/api"])).toMatchObject(incomplete)

    // The worker stops before the write: the position does not move.
    fake.left = 100
    trees.next = "crash"
    await expect(trees.sync(connectionId)).rejects.toThrow("The worker stopped")
    const lost = commentReads().slice(0, -1)
    expect(await status(connectionId, ["acme/api"])).toMatchObject(incomplete)

    // A new process has only the position in Postgres.
    initDb(process.env.DATABASE_URL ?? "")
    fake.left = 100
    await trees.sync(connectionId)
    const second = commentReads().slice(0, -1)
    expect(second).toEqual(lost)
    // Only the one at the position is read again: another can have its time.
    expect(second.filter((read) => first.includes(read))).toHaveLength(1)
    expect(await status(connectionId, ["acme/api"])).toMatchObject(incomplete)

    fake.left = Number.POSITIVE_INFINITY
    expect((await trees.sync(connectionId)).continueLater).toBeUndefined()
    expect(changed()).toBe(230)
    expect(await status(connectionId, ["acme/api"])).toBeNull()
  })

  it("reads a change again when the writer dropped it", async () => {
    fake.repositories.set("acme/api", pullRequests(1))
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-drop", ["acme/api"])
    const trees = new Trees()
    trees.next = "drop"
    await trees.sync(connectionId)
    expect(trees.tree(workspaceId).size).toBe(0)
    await trees.sync(connectionId)
    expect(trees.tree(workspaceId).size).toBe(1)
  })

  it("shows a stopped webhook read until a full sync reads the change", async () => {
    const items = pullRequests(1, { commented: true })
    fake.repositories.set("acme/api", items)
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-hook", ["acme/api"])
    const trees = new Trees()
    await trees.sync(connectionId)
    Object.assign(items[0] ?? {}, {
      updatedAt: daysAgo(0),
      comments: [{ body: "One more thought" }],
    })
    fake.left = 1
    expect(
      await trees.sync(connectionId, {
        changes: [{ repository: "acme/api", id: 1 }],
      }),
    ).toMatchObject({ continueLater: true })
    expect(await status(connectionId, ["acme/api"])).not.toBeNull()
    fake.left = Number.POSITIVE_INFINITY
    await trees.sync(connectionId)
    expect(trees.tree(workspaceId).get(`${API}1.md`)).toContain(
      "One more thought",
    )
    expect(await status(connectionId, ["acme/api"])).toBeNull()
  })

  it("reads only the pull request that changed, and one whose write was lost", async () => {
    fake.repositories.set("acme/api", pullRequests(3, { commented: true }))
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-later", ["acme/api"])
    const trees = new Trees()
    await trees.sync(connectionId)
    const [first] = fake.repositories.get("acme/api") ?? []
    if (!first) throw new Error("No pull request")
    first.updatedAt = daysAgo(-0.01)
    first.comments = [{ body: "One more thought" }]
    trees.tree(workspaceId).delete(`${API}3.md`)
    await trees.sync(connectionId)
    expect(fake.requests).toEqual([
      "changes acme/api 1",
      "comments acme/api 1",
      "list acme/api 1",
      "comments acme/api 3",
    ])
    expect(trees.tree(workspaceId).get(`${API}1.md`)).toContain(
      "One more thought",
    )
    expect(trees.tree(workspaceId).size).toBe(3)
  })

  it("gives a second Workspace the files that only the first one has", async () => {
    fake.repositories.set("acme/api", pullRequests(2))
    const connectionId = await addConnection()
    await addSource(connectionId, "bb-one", ["acme/api"])
    const trees = new Trees()
    await trees.sync(connectionId)
    const second = await addSource(connectionId, "bb-two", ["acme/api"])
    await trees.sync(connectionId)
    expect(trees.tree(second).size).toBe(2)
  })

  it("reads the others when the comments of one fail, and that one the next time", async () => {
    fake.repositories.set("acme/api", pullRequests(3, { commented: true }))
    fake.broken.add(2)
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-broken", ["acme/api"])
    const trees = new Trees()
    await trees.sync(connectionId)
    expect([...trees.tree(workspaceId).keys()].sort()).toEqual([
      `${API}1.md`,
      `${API}3.md`,
    ])
    expect(await status(connectionId, ["acme/api"])).toMatchObject({
      detail: expect.stringContaining(
        "Some changed pull requests are not read yet.",
      ),
    })
    fake.broken.clear()
    await trees.sync(connectionId)
    expect(trees.tree(workspaceId).size).toBe(3)
    expect(await status(connectionId, ["acme/api"])).toBeNull()
  })

  it("applies a webhook event with one list request, and only to the changed pull request", async () => {
    fake.repositories.set("acme/api", pullRequests(2))
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-event", ["acme/api"])
    const trees = new Trees()
    await trees.sync(connectionId, {
      changes: [
        { repository: "acme/api", id: 2 },
        // Not merged or declined any more, or never: it writes nothing.
        { repository: "acme/api", id: 99 },
      ],
    })
    expect(fake.requests).toEqual(["list acme/api 2,99"])
    expect([...trees.tree(workspaceId).keys()]).toEqual([`${API}2.md`])
  })
})

describe("each kind of request with each failure", () => {
  const REPOSITORIES = ["acme/web", "acme/api"]
  /** A merged one with comments in each repository, and one from a fork. */
  const start = () => {
    const base = commits[0] ?? ""
    fake.diffstats.set(`dddddddddddd..${base}`, ["src/fork.ts"])
    fake.repositories.set("acme/web", [
      {
        id: 1,
        updatedAt: daysAgo(5),
        base,
        merge: commits[2],
        comments: [{ body: "One" }],
      },
      {
        id: 2,
        state: "DECLINED",
        updatedAt: daysAgo(6),
        base,
        source: "dddddddddddd",
        comments: [{ body: "Two" }],
      },
    ])
    fake.repositories.set("acme/api", [
      { id: 3, updatedAt: daysAgo(7), comments: [{ body: "Three" }] },
    ])
  }
  /** Each pull request gets a new comment, and one is new. */
  const change = () => {
    for (const items of fake.repositories.values())
      for (const item of items) {
        item.updatedAt = daysAgo(0)
        item.comments?.push({ body: "Later" })
      }
    fake.repositories.get("acme/api")?.push({ id: 4, updatedAt: daysAgo(0) })
  }
  const event = {
    changes: [
      { repository: "acme/web", id: 1 },
      { repository: "acme/web", id: 2 },
      { repository: "acme/api", id: 3 },
      { repository: "acme/api", id: 4 },
    ],
  }

  /** One Workspace of its own, and each content that a path ever got. */
  async function workspace() {
    const connectionId = await addConnection()
    const workspaceId = await addSource(
      connectionId,
      `bb-table-${Math.random().toString(36).slice(2, 8)}`,
      REPOSITORIES,
    )
    const trees = new Trees()
    const written = new Map<string, Set<string>>()
    return {
      connectionId,
      trees,
      written,
      files: () => Object.fromEntries(trees.tree(workspaceId)),
      async sync(of?: BitbucketSourceEvent) {
        await trees.sync(connectionId, of).catch(() => {})
        for (const { files } of trees.writes)
          for (const { path, content } of files)
            written.set(path, (written.get(path) ?? new Set()).add(content))
      },
    }
  }
  type Workspace = Awaited<ReturnType<typeof workspace>>
  type Sync = "import" | "changes" | "event"

  /** Break one sync with `fault`, then let the next ones pass. */
  async function check(
    kind: Sync,
    fault: (at: Workspace) => unknown,
    options: { lasts?: boolean } = {},
  ) {
    start()
    const broken = await workspace()
    const good = await workspace()
    if (kind !== "import") {
      for (const at of [broken, good]) await at.sync()
      for (const at of [broken, good]) at.written.clear()
      change()
    }
    if (options.lasts) await fault(good)
    await good.sync()
    fake.failure = undefined
    await fault(broken)
    await broken.sync(kind === "event" ? event : undefined)
    // Complete only when each file is there as the good read writes it.
    if ((await status(broken.connectionId, REPOSITORIES)) === null)
      expect(broken.files()).toEqual(good.files())
    if (!options.lasts) {
      fake.failure = undefined
      fake.endless.clear()
    }
    fake.left = Number.POSITIVE_INFINITY
    await setRequests(broken.connectionId, 0)
    await broken.sync()
    expect(broken.files()).toEqual(good.files())
    expect(await status(broken.connectionId, REPOSITORIES)).toBeNull()
    // No file had another content in between.
    for (const contents of broken.written.values())
      expect(contents.size).toBe(1)
  }
  const setRequests = (connectionId: string, count: number) =>
    withOrgDbContext(seed.orgId, (db) =>
      db
        .update(connections)
        .set({
          config: sql`${connections.config} || ${JSON.stringify({
            requests: count ? [{ at: new Date().toISOString(), count }] : [],
          })}::jsonb`,
        })
        .where(eq(connections.id, connectionId)),
    )

  const kinds: Record<string, [RegExp, Sync[]]> = {
    list: [/pullrequests\?.*sort=/, ["import", "changes"]],
    "pull request": [/pullrequests\?.*q=id=/, ["event"]],
    comments: [/\/comments\?/, ["import", "changes", "event"]],
    diffstat: [/\/diffstat\//, ["import", "changes", "event"]],
  }
  it.each(
    Object.entries(kinds).flatMap(([name, [url, syncs]]) =>
      syncs.flatMap((kind) =>
        ([429, 500, 404, "no answer"] as const).map(
          (how) => [name, how, kind, url] as const,
        ),
      ),
    ),
  )("%s, %s, in the sync %s", async (name, how, kind, url) => {
    // Bitbucket has no diffstat: this answer is final, and the file says so.
    const lasts = name === "diffstat" && how === 404
    await check(
      kind,
      () => {
        fake.failure = { url, how }
      },
      { lasts },
    )
  })

  it.each(["import", "changes", "event"] as const)(
    "the end of the requests at each request of the sync %s",
    async (kind) => {
      // The limit of Bitbucket and the one of ctxpipe, in turn.
      for (let left = 0; left < 9; left += 1)
        await check(kind, ({ connectionId }) => {
          if (left % 2) return setRequests(connectionId, 600 - left)
          fake.left = left
          return undefined
        })
    },
    60_000,
  )

  it.each(["import", "changes", "event"] as const)(
    "a list with no end in the sync %s",
    async (kind) => {
      for (const endless of ["acme/web", 1, 2])
        await check(kind, () => {
          fake.endless.add(endless)
        })
    },
    60_000,
  )

  it.each(["crash", "drop"] as const)("a %s before the write", async (next) => {
    for (const kind of ["import", "changes", "event"] as const)
      await check(kind, ({ trees }) => {
        trees.next = next
      })
  })

  it("a failure of the second try too", async () => {
    start()
    const at = await workspace()
    fake.failure = { url: /\/comments\?/, how: 500 }
    await at.sync()
    fake.failure = { url: /q=id=/, how: 500 }
    await at.sync()
    expect(await status(at.connectionId, REPOSITORIES)).not.toBeNull()
    fake.failure = undefined
    await at.sync()
    expect(Object.keys(at.files())).toHaveLength(3)
    expect(await status(at.connectionId, REPOSITORIES)).toBeNull()
  })

  it.each([429, 500, 404, "no answer", "budget"] as const)(
    "the access check, %s: it tells that the repository is out of reach, and does not throw",
    async (how) => {
      const connectionId = await addConnection()
      if (how === "budget") await setRequests(connectionId, 600)
      else fake.failure = { url: /refs\/branches/, how }
      expect(
        await bitbucketSourceAdapter.checkAccess?.({
          orgId: seed.orgId,
          connectionId,
          scope: { repositories: ["globex/one"] },
          env,
        }),
      ).toContain("cannot read the pull requests of the Bitbucket repository")
    },
  )
})

describe("the access", () => {
  it("sends no request for a Workspace whose repository the GitHub App does not cover, and tells nothing", async () => {
    fake.repositories.set("acme/web", pullRequests(1))
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-foreign", [
      "acme/web",
    ])
    const name = `acme/bb-foreign-${seed.suffix}`
    const trees = new Trees()
    fake.gitChecks = 0
    fake.received.length = 0
    const project = async () => {
      await projectWorkspaceSources({
        orgId: seed.orgId,
        workspaceId,
        revision: "a".repeat(40),
        repositoryUrl: `https://github.com/${name}.git`,
        text: null,
        files: [
          {
            path: "sources/bitbucket/web.md",
            text: `---\nprovider: bitbucket\nconnection: ${connectionId}\nrepositories:\n  - acme/web\n  - globex/gone\n---\n`,
          },
        ],
        env,
      })
    }
    const resume = () =>
      resumeConnectionSources({
        adapter: bitbucketSourceAdapter,
        orgId: seed.orgId,
        connectionId,
        env,
      })
    const detail = async () =>
      (await listWorkspaceSourceRows({ orgId: seed.orgId, workspaceId })).map(
        (row) => [row.status, row.statusDetail],
      )

    github.lost.add(name)
    await trees.sync(connectionId)
    await project()
    expect(await detail()).toEqual([
      ["out_of_access", expect.stringContaining("GitHub App")],
    ])
    await resume()
    expect(await detail()).toEqual([
      ["out_of_access", expect.stringContaining("GitHub App")],
    ])
    expect([fake.requests, fake.received, fake.gitChecks]).toEqual([[], [], 0])

    // An outage of GitHub is no answer: the caller tries again.
    github.lost.clear()
    github.down.add(name)
    await expect(project()).rejects.toThrow("Try again")
    expect(fake.received).toEqual([])

    github.down.clear()
    await resume()
    expect(await detail()).toEqual([
      ["out_of_access", expect.stringContaining("globex/gone")],
    ])
  })

  it("reads nothing for the rows of an earlier repository or revision of a Workspace", async () => {
    fake.repositories.set("acme/web", pullRequests(1))
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-moved", ["acme/web"])
    const trees = new Trees()
    fake.received.length = 0
    const setActive = (values: {
      activeProjectionSha?: string
      activeProjectionUrl?: string
    }) =>
      withOrgDbContext(seed.orgId, (db) =>
        db.update(workspaces).set(values).where(eq(workspaces.id, workspaceId)),
      )
    const later = { fetchedScopes: 0, continueLater: true }
    await setActive({ activeProjectionSha: "b".repeat(40) })
    expect(await trees.sync(connectionId)).toMatchObject(later)
    await setActive({
      activeProjectionSha: "a".repeat(40),
      activeProjectionUrl: "https://github.com/member/own.git",
    })
    expect(await trees.sync(connectionId)).toEqual({
      fetchedScopes: 0,
      workspaces: [],
    })

    // The files came from a repository of a member. The Workspace has a covered
    // one by now, which does not approve them.
    await projectWorkspaceSources({
      orgId: seed.orgId,
      workspaceId,
      revision: "a".repeat(40),
      repositoryUrl: "https://github.com/member/own.git",
      text: null,
      files: [
        {
          path: "sources/bitbucket/web.md",
          text: `---\nprovider: bitbucket\nconnection: ${connectionId}\nrepositories:\n  - acme/web\n---\n`,
        },
      ],
      env,
    })
    const [row] = await listWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId,
    })
    expect(row).toMatchObject({
      status: "out_of_access",
      statusDetail: expect.stringContaining("GitHub App"),
    })
    expect(fake.received).toEqual([])
  })

  it("keeps the files and marks the connection revoked when Bitbucket refuses the token", async () => {
    fake.repositories.set("acme/api", pullRequests(1))
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-revoked", [
      "acme/api",
    ])
    const trees = new Trees()
    await trees.sync(connectionId)
    fake.tokens.clear()
    await trees.sync(connectionId)
    expect(trees.tree(workspaceId).size).toBe(1)
    expect(
      (await getBitbucketConnectionConfig(seed.orgId, connectionId))?.status,
    ).toBe("revoked")
    expect(await status(connectionId, ["acme/api"])).toMatchObject({
      status: "out_of_access",
      detail: expect.stringContaining("Reconnect Bitbucket"),
    })
    // A revoked connection sends its token no more.
    await trees.sync(connectionId)
    expect(fake.requests).toEqual([])
    expect(trees.tree(workspaceId).size).toBe(1)
  })

  it("keeps the files of a repository that is gone or renamed, and reads the others", async () => {
    fake.repositories.set("acme/web", pullRequests(1))
    fake.repositories.set("acme/api", pullRequests(1))
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-gone", [
      "acme/web",
      "acme/api",
    ])
    const trees = new Trees()
    trees.tree(workspaceId).set(`${WEB}7.md`, "old")
    fake.tokens.set("token-1", ["acme/api"])
    await trees.sync(connectionId)
    expect([...trees.tree(workspaceId).keys()].sort()).toEqual([
      `${API}1.md`,
      `${WEB}7.md`,
    ])
    const [row] = await listWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId,
    })
    // One failed sync is not enough to take the source out of access.
    expect(row?.status).toBe("ok")
    expect(
      await bitbucketSourceAdapter.checkAccess?.({
        orgId: seed.orgId,
        connectionId,
        scope: { repositories: ["acme/web", "acme/api"] },
        env,
      }),
    ).toContain("the Bitbucket repository acme/web.")
  })
})

it("removes the files of a removed source, and keeps the repository of another source", async () => {
  const connectionId = await addConnection()
  const workspaceId = await addSource(connectionId, "removed", ["acme/api"])
  const writes = await cleanupRemovedSources({
    orgId: seed.orgId,
    workspaceId,
    revision: "b".repeat(40),
    removed: [
      {
        provider: "bitbucket",
        connectionId,
        scope: { repositories: ["acme/web", "acme/api"] },
      },
    ],
    adapters: { bitbucket: bitbucketSourceAdapter },
    write: async () => {},
  })
  expect(writes).toMatchObject([
    { provider: "bitbucket", files: [], ownedPrefixes: [WEB] },
  ])
})
