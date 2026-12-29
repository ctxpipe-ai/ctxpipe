import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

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
import {
  syncConnectionSources,
  type WorkspaceSliceWrite,
  cleanupRemovedSources,
} from "../../domain/workspace-sources/sync.js"
import { encryptConnectionSecret } from "../../lib/connection-secrets.js"
import {
  BITBUCKET_REQUESTS_PER_HOUR,
  getBitbucketConnectionConfig,
  takeBitbucketRequests,
} from "../../models/bitbucket-connector.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { createLogger, withLogger } from "../../observability/logger.js"
import { bitbucketApi } from "../../test/bitbucket-api.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { usePlainGitNetwork } from "../git/plain-git-remote.js"
import type { BitbucketSourceEvent } from "./source-event.js"
import { bitbucketSourceAdapter } from "./workspace-source-adapter.js"

const { fake, handlers } = bitbucketApi()
useMswServer(...handlers)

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
  fake.requests.length = 0
})

const addConnection = (token = "token-1") =>
  seed.addConnection("bitbucket", {
    repository: "acme/web",
    accessTokenEnc: encryptConnectionSecret(token, env),
    webhookSecrets: [],
    status: "installed",
  })

async function addSource(
  connectionId: string,
  slug: string,
  repositories: string[],
) {
  const workspaceId = await seed.addWorkspace(slug)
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
            sha: createHash("sha1")
              .update(`blob ${Buffer.byteLength(content)}\0`)
              .update(content)
              .digest("hex"),
          })),
        write: async (write) => {
          this.writes.push(write)
          const tree = this.tree(write.workspaceId)
          for (const file of write.files) tree.set(file.path, file.content)
          for (const path of write.deletePaths ?? []) tree.delete(path)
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
const pullRequests = (
  count: number,
  options: { from?: number; day?: number; comments?: number } = {},
) =>
  Array.from({ length: count }, (_, index) => ({
    id: (options.from ?? 1) + index,
    updatedAt: daysAgo((options.day ?? 10) + index / 100),
    comments: Array.from({ length: options.comments ?? 0 }, () => ({
      body: "Looks good",
    })),
  }))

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
      { id: 2, state: "DECLINED", updatedAt: daysAgo(4), reason: "Not needed" },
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

  it("needs at most 204 requests for 200 pull requests, reads no older one, and then one request a day", async () => {
    fake.repositories.set("acme/api", pullRequests(230, { comments: 1 }))
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-budget", ["acme/api"])
    const trees = new Trees()
    await trees.sync(connectionId)
    expect(trees.tree(workspaceId).size).toBe(200)
    expect(fake.requests).toHaveLength(204)
    await trees.sync(connectionId)
    expect(fake.requests).toEqual(["list acme/api 1"])
    expect(trees.writes).toEqual([])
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
    const take = (id: string, count: number) =>
      takeBitbucketRequests({ orgId: seed.orgId, connectionId: id, count })
    const taken = await Promise.all(
      Array.from({ length: 10 }, () => take(connectionId, 100)),
    )
    expect(taken.reduce((sum, count) => sum + count, 0)).toBe(
      BITBUCKET_REQUESTS_PER_HOUR,
    )
    expect(await take(other, 5)).toBe(5)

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
    fake.repositories.set("acme/web", pullRequests(60, { comments: 1 }))
    fake.repositories.set("acme/api", pullRequests(60, { comments: 1 }))
    const connectionId = await addConnection()
    const workspaceId = await addSource(connectionId, "bb-order", [
      "acme/web",
      "acme/api",
    ])
    const trees = new Trees()
    // The four list pages, and then the comments of 20 pull requests.
    fake.left = 24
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
        "The first import is not complete: 20 of 120 pull requests are here.",
      ),
    })

    fake.left = Number.POSITIVE_INFINITY
    expect((await trees.sync(connectionId)).continueLater).toBeUndefined()
    // Not one comments request for a pull request that the first part read.
    expect(
      fake.requests.filter((request) => request.startsWith("comments")),
    ).toHaveLength(100)
    expect(tree.size).toBe(120)
    expect(await status(connectionId, ["acme/web", "acme/api"])).toBeNull()
  })

  it("stops when Bitbucket says that the limit is near", async () => {
    fake.repositories.set("acme/api", pullRequests(3, { comments: 1 }))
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

describe("later syncs", () => {
  it("reads only the pull request that changed, and one whose write was lost", async () => {
    fake.repositories.set("acme/api", pullRequests(3, { comments: 1 }))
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
      "list acme/api 1",
      "comments acme/api 1",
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
    fake.repositories.set("acme/api", pullRequests(3, { comments: 1 }))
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
      detail: expect.stringContaining("2 of 3 pull requests"),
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

describe("the access", () => {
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
