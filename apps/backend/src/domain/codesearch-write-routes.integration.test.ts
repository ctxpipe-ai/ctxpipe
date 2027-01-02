import { existsSync } from "node:fs"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { config } from "dotenv"
import { and, eq, inArray } from "drizzle-orm"
import { initLogger } from "evlog"
import { http, HttpResponse } from "msw"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { useMswServer } from "../../test/msw.js"
import { signUpstreamJwt } from "../auth/upstreamJwt.js"
import { parseEnv } from "../config/env.js"
import { closeDb, getSystemDb, initDb, withOrgDbContext } from "../db/client.js"
import { organizations } from "../db/schema/auth.js"
import { repositories } from "../db/schema/repositories.js"
import { repositoryCheckouts } from "../db/schema/repository_checkouts.js"
import { DEFAULT_CHECKOUT_KEY } from "../models/repositories.js"
import {
  activateRepositoryIngestionRequest,
  prepareRepositoryIngestionRequest,
  RepositoryBeingDeletedError,
} from "../models/repository-ingestion-requests.js"
import { enqueueRepositoryIngestionWorkflow } from "../openworkflow/enqueue-repository-ingestion.js"
import { repositoryDeletion } from "../openworkflow/workflows/repository-deletion.js"
import { repositoryIngestionOrchestrator } from "../openworkflow/workflows/repository-ingestion-orchestrator.js"
import {
  codesearchIndexCloneCheckout,
  codesearchIndexDetectLanguages,
  codesearchIndexMergeScip,
  codesearchIndexScipLang,
  codesearchIndexZoekt,
} from "./codeIngestion/codesearchIndexPhases.js"
import {
  collectRepositoryCheckouts,
  sweepRepositoryDisk,
} from "./codesearchCheckoutGc.js"
import {
  deleteOrgRepositories,
  deleteRepositoryWithCodesearchData,
} from "./repositoryDeletion.js"

// The codesearch routes that change the data of a repository, with the real
// codesearch app, the real database and the tokens of the backend signer.
// Each change of data needs a service token whose subject names the
// operation and the repository, with no Workspace scope. The delete paths of
// the backend reach the same codesearch app through msw.

const __dirname = fileURLToPath(new URL(".", import.meta.url))
config({ path: resolve(__dirname, "../../.env.local") })

// config/paths.js of codesearch reads these when it loads.
const { data } = await vi.hoisted(async () => {
  const { mkdtemp } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const data = await mkdtemp(join(tmpdir(), "codesearch-write-routes-"))
  vi.stubEnv("REPO_CACHE_DIR", join(data, "repo-cache"))
  vi.stubEnv("ZOEKT_INDEX_DIR", join(data, "zoekt-index"))
  vi.stubEnv("CODESEARCH_URL", "http://codesearch.test")
  return { data }
})

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`
const orgId = `org_test_cs_writes_${suffix}`
const otherOrgId = `org_test_cs_writes_other_${suffix}`
const deletedOrgId = `org_test_cs_writes_deleted_${suffix}`
// The ids of codesearch routes are base32: `repo_[a-z2-7]+`.
const base32 = (text: string) => text.toLowerCase().replace(/[^a-z2-7]/g, "a")
const target = `repo_target${base32(suffix)}`
const linked = `repo_linked${base32(suffix)}`
const sha = "a".repeat(40)

type App = {
  request: (path: string, init: RequestInit) => Response | Promise<Response>
}
let app: App
let scopeDir: (orgId: string, repoId: string) => string
let revisionShard: (orgId: string, repoId: string) => string

async function token(claims: Parameters<typeof signUpstreamJwt>[0]["claims"]) {
  const env = parseEnv(process.env)
  return signUpstreamJwt({
    env,
    audience: env.AUTH_TOKEN_AUDIENCE_CODESEARCH ?? "codesearch",
    claims,
  })
}

function post(path: string, bearer: string, body?: unknown) {
  return app.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

/** A file in the folder of the target repository: the data of a purge. */
const marker = () => join(scopeDir(orgId, target), "marker")

function setIndexingStatus(id: string, status: "unindexing" | null) {
  return withOrgDbContext(orgId, (db) =>
    db
      .update(repositories)
      .set({ indexingStatus: status })
      .where(eq(repositories.id, id)),
  )
}

let seeded = 0
/** A repository with a published checkout and a file of codesearch data. */
async function seedRepository(org: string) {
  seeded += 1
  const id = `repo_seed${seeded === 1 ? "" : "b".repeat(seeded)}${base32(suffix)}`
  await withOrgDbContext(org, async (db) => {
    await db.insert(repositories).values({
      id,
      orgId: org,
      name: id,
      gitUrl: `https://example.invalid/${id}.git`,
    })
    await db.insert(repositoryCheckouts).values({
      id: `checkout_${id}`,
      orgId: org,
      repositoryId: id,
      checkoutKey: DEFAULT_CHECKOUT_KEY,
    })
  })
  const file = join(scopeDir(org, id), "marker")
  await mkdir(scopeDir(org, id), { recursive: true })
  await writeFile(file, "data")
  const shard = revisionShard(org, id)
  await writeFile(shard, "shard")
  return { id, file, shard }
}

function readRepository(org: string, id: string) {
  return withOrgDbContext(org, async (db) => {
    const [row] = await db
      .select({ indexingStatus: repositories.indexingStatus })
      .from(repositories)
      .where(and(eq(repositories.id, id), eq(repositories.orgId, org)))
    return row ?? null
  })
}

/** Sends a request of a backend client to the real codesearch app. */
function forwardToCodesearch(request: Request) {
  return app.request(new URL(request.url).pathname, {
    method: request.method,
    headers: request.headers,
    body: request.method === "GET" ? undefined : request.body,
    duplex: "half",
  } as RequestInit)
}

const codesearch = useMswServer(
  http.post("http://codesearch.test/:repoId/purge", ({ request }) =>
    forwardToCodesearch(request),
  ),
)

beforeAll(async () => {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error("DATABASE_URL is required")
  if (!process.env.AUTH_SECRET) throw new Error("AUTH_SECRET is required")
  initDb(databaseUrl)
  await getSystemDb()
    .insert(organizations)
    .values({
      id: deletedOrgId,
      name: deletedOrgId,
      slug: deletedOrgId.replaceAll("_", "-"),
      createdAt: new Date(),
    })
  for (const [org, id] of [
    [orgId, target],
    [orgId, linked],
  ] as const)
    await withOrgDbContext(org, (db) =>
      db.insert(repositories).values({
        id,
        orgId: org,
        name: id,
        gitUrl: `https://example.invalid/${id}.git`,
      }),
    )
  // Silent, not disabled: a codesearch route reads the request logger.
  initLogger({ silent: true })
  await mkdir(join(data, "zoekt-index"), { recursive: true })
  const { createApp } = await import("../../../codesearch/src/app/app.js")
  const paths = await import("../../../codesearch/src/config/paths.js")
  scopeDir = paths.repositoryScopeDir
  const zoekt =
    await import("../../../codesearch/src/domain/zoekt/shardPrefix.js")
  // A cold shard of a revision checkout: a purge removes it too.
  revisionShard = (orgId, repoId) =>
    join(
      data,
      "zoekt-index",
      `${zoekt.zoektShardFilePrefix(
        zoekt.zoektRepositoryName({
          orgId,
          repoId,
          checkoutKey: `rev:${"a".repeat(40)}`,
        }),
      )}v16.00000.zoekt`,
    )
  app = createApp({
    DATABASE_URL: databaseUrl,
    AUTH_SECRET: process.env.AUTH_SECRET,
    PORT: 0,
    NODE_ENV: "test",
  })
})

beforeEach(async () => {
  await mkdir(scopeDir(orgId, target), { recursive: true })
  await writeFile(marker(), "data")
})

afterAll(async () => {
  await withOrgDbContext(orgId, (db) =>
    db.delete(repositories).where(eq(repositories.orgId, orgId)),
  )
  await withOrgDbContext(deletedOrgId, (db) =>
    db.delete(repositories).where(eq(repositories.orgId, deletedOrgId)),
  )
  await getSystemDb()
    .delete(organizations)
    .where(inArray(organizations.id, [deletedOrgId]))
  await closeDb()
  await rm(data, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

describe("the purge of a repository", () => {
  // The backend marks the row `unindexing` before it purges.
  beforeAll(() => setIndexingStatus(target, "unindexing"))
  afterAll(() => setIndexingStatus(target, null))

  it.each([
    {
      name: "a Workspace token that links the repository",
      claims: () => ({
        sub: `repo:${target}`,
        orgId,
        principal: "service" as const,
        workspaceId: "ws_in_scope",
        workspaceRepositoryIds: [target],
      }),
    },
    {
      name: "a Workspace token that does not link the repository",
      claims: () => ({
        sub: `repo:${linked}`,
        orgId,
        principal: "service" as const,
        workspaceId: "ws_out_of_scope",
        workspaceRepositoryIds: [linked],
      }),
    },
    {
      name: "a token of an ingestion run",
      claims: () => ({
        sub: `repo:${target}`,
        orgId,
        principal: "service" as const,
        repositoryRevisions: [{ repositoryId: target, sha }],
      }),
    },
    {
      name: "a read token of the repository",
      claims: () => ({
        sub: `repo:${target}`,
        orgId,
        principal: "service" as const,
      }),
    },
    {
      name: "a service token for another operation",
      claims: () => ({
        sub: `repo-gc:${target}`,
        orgId,
        principal: "service" as const,
      }),
    },
    {
      name: "a purge token of another repository",
      claims: () => ({
        sub: `repo-purge:${linked}`,
        orgId,
        principal: "service" as const,
      }),
    },
    {
      name: "a purge token with a Workspace scope",
      claims: () => ({
        sub: `repo-purge:${target}`,
        orgId,
        principal: "service" as const,
        workspaceId: "ws_in_scope",
        workspaceRepositoryIds: [target],
      }),
    },
    {
      name: "a purge token of another organization",
      claims: () => ({
        sub: `repo-purge:${target}`,
        orgId: otherOrgId,
        principal: "service" as const,
      }),
    },
    {
      name: "a Workspace token of another organization",
      claims: () => ({
        sub: `repo:${target}`,
        orgId: otherOrgId,
        principal: "service" as const,
        workspaceId: "ws_other_org",
        workspaceRepositoryIds: [target],
      }),
    },
  ])("refuses $name, and keeps the data", async ({ claims }) => {
    const response = await post(`/${target}/purge`, await token(claims()))
    expect(response.status).toBe(403)
    expect(existsSync(marker())).toBe(true)
  })

  it("keeps the data of a repository that is not marked for deletion", async () => {
    await setIndexingStatus(target, null)
    try {
      const response = await post(
        `/${target}/purge`,
        await token({
          sub: `repo-purge:${target}`,
          orgId,
          principal: "service",
        }),
      )
      expect(response.status).toBe(403)
      expect(existsSync(marker())).toBe(true)
    } finally {
      await setIndexingStatus(target, "unindexing")
    }
  })

  it("purges the repository with the purge token of the backend", async () => {
    const response = await post(
      `/${target}/purge`,
      await token({
        sub: `repo-purge:${target}`,
        orgId,
        principal: "service",
      }),
    )
    expect(response.status).toBe(200)
    expect(existsSync(marker())).toBe(false)
  })
})

// codesearch-route-auth.integration.test.ts covers each route under /index.
describe("the GC routes of a repository", () => {
  const routes = [
    { path: "checkouts/delete", body: { checkoutKeys: [`rev:${sha}`] } },
    { path: "checkouts/sweep", body: {} },
  ]

  it.each(routes)(
    "refuses POST /{repoId}/$path to a Workspace token and to a read token",
    async ({ path, body }) => {
      for (const claims of [
        {
          sub: `repo:${target}`,
          orgId,
          principal: "service" as const,
          workspaceId: "ws_in_scope",
          workspaceRepositoryIds: [target],
        },
        { sub: `repo:${target}`, orgId, principal: "service" as const },
        {
          sub: `repo-purge:${target}`,
          orgId,
          principal: "service" as const,
        },
      ]) {
        const response = await post(
          `/${target}/${path}`,
          await token(claims),
          body,
        )
        expect({
          path,
          sub: claims.sub,
          status: response.status,
          body: await response.json(),
        }).toEqual({
          path,
          sub: claims.sub,
          status: 403,
          body: { error: "Access denied" },
        })
      }
      expect(existsSync(marker())).toBe(true)
      // The GC token of the backend passes the check.
      const response = await post(
        `/${target}/${path}`,
        await token({
          sub: `repo-gc:${target}`,
          orgId,
          principal: "service",
        }),
        body,
      )
      expect({ path, status: response.status }).not.toEqual({
        path,
        status: 403,
      })
    },
  )
})

describe("an index phase of a repository that is marked for deletion", () => {
  it("refuses the phase, so that no index writes after the purge", async () => {
    const repo = await seedRepository(orgId)
    const phase = async () =>
      (
        await post(
          `/${repo.id}/index/detect-languages`,
          await token({
            sub: `repo-index:${repo.id}`,
            orgId,
            principal: "service",
          }),
          { ingestMode: "full" },
        )
      ).status
    expect(await phase()).not.toBe(404)
    await setIndexingStatus(repo.id, "unindexing")
    expect(await phase()).toBe(404)
  })
})

describe("the delete paths of a repository", () => {
  it("the deletion workflow removes the row and the codesearch data", async () => {
    // The workflow reads the organization row.
    const repo = await seedRepository(deletedOrgId)
    const result = await repositoryDeletion.fn({
      input: { orgId: deletedOrgId, repositoryId: repo.id },
      step: {
        run: (_: unknown, work: () => unknown) => work(),
        sleep: async () => undefined,
      } as never,
      version: null,
      run: { id: `run_${repo.id}` } as never,
    })
    expect(result).toMatchObject({ deleted: true })
    expect(await readRepository(deletedOrgId, repo.id)).toBeNull()
    expect(existsSync(repo.file)).toBe(false)
    expect(existsSync(repo.shard)).toBe(false)
  })

  it("the delete of an organization removes each row and its codesearch data", async () => {
    const repos = [
      await seedRepository(deletedOrgId),
      await seedRepository(deletedOrgId),
    ]
    // The worker deletes them after the organization row is gone.
    await getSystemDb()
      .delete(organizations)
      .where(eq(organizations.id, deletedOrgId))
    expect(await deleteOrgRepositories(deletedOrgId)).toBe(2)
    for (const repo of repos) {
      expect(await readRepository(deletedOrgId, repo.id)).toBeNull()
      expect(existsSync(repo.file)).toBe(false)
      expect(existsSync(repo.shard)).toBe(false)
    }
  })

  it("refuses an index run between the purge and the delete of the row", async () => {
    const repo = await seedRepository(orgId)
    const result = await deleteRepositoryWithCodesearchData(
      { orgId, repositoryId: repo.id },
      async (name, run) => {
        if (name === "delete-row") {
          // A reindex after the purge step, also from a run that a crash
          // recovery starts again, cannot take the row out of `unindexing`.
          const input = { orgId, repositoryId: repo.id }
          await expect(
            prepareRepositoryIngestionRequest(input),
          ).rejects.toBeInstanceOf(RepositoryBeingDeletedError)
          await expect(
            activateRepositoryIngestionRequest(input, `run_${repo.id}`),
          ).rejects.toBeInstanceOf(RepositoryBeingDeletedError)
          // The webhook, the scripts and the routes skip the repository.
          expect(
            await enqueueRepositoryIngestionWorkflow(input, {
              error: (error) => {
                throw error
              },
            }),
          ).toBeNull()
          expect(await readRepository(orgId, repo.id)).toEqual({
            indexingStatus: "unindexing",
          })
        }
        return run()
      },
    )
    expect(result).toEqual({ found: true, deleted: true })
    expect(existsSync(repo.file)).toBe(false)
    expect(existsSync(repo.shard)).toBe(false)
  })

  it("ends an index run that starts on a repository marked for deletion, or after its delete", async () => {
    const start = (repositoryId: string) =>
      repositoryIngestionOrchestrator.fn({
        input: { orgId, repositoryId },
        step: { run: (_: unknown, work: () => unknown) => work() } as never,
        version: null,
        run: { id: `run_${repositoryId}` } as never,
      })
    const repo = await seedRepository(orgId)
    await setIndexingStatus(repo.id, "unindexing")
    expect(await start(repo.id)).toEqual({
      aborted: "repository_deleted",
      repositoryId: repo.id,
    })
    expect(await readRepository(orgId, repo.id)).toEqual({
      indexingStatus: "unindexing",
    })
    // A queued run that starts after the delete of the row.
    await deleteRepositoryWithCodesearchData({ orgId, repositoryId: repo.id })
    expect(await start(repo.id)).toEqual({
      aborted: "repository_deleted",
      repositoryId: repo.id,
    })
  })

  it("keeps the row, marked for deletion, when the purge fails, and a retry purges", async () => {
    const repo = await seedRepository(orgId)
    codesearch.use(
      http.post(
        "http://codesearch.test/:repoId/purge",
        () => HttpResponse.json({ error: "failed" }, { status: 500 }),
        { once: true },
      ),
    )
    await expect(
      deleteRepositoryWithCodesearchData({ orgId, repositoryId: repo.id }),
    ).rejects.toThrow(/codesearch purge failed \(500\)/)
    expect(await readRepository(orgId, repo.id)).toEqual({
      indexingStatus: "unindexing",
    })
    expect(existsSync(repo.file)).toBe(true)
    expect(existsSync(repo.shard)).toBe(true)

    expect(
      await deleteRepositoryWithCodesearchData({
        orgId,
        repositoryId: repo.id,
      }),
    ).toEqual({ found: true, deleted: true })
    expect(await readRepository(orgId, repo.id)).toBeNull()
    expect(existsSync(repo.file)).toBe(false)
    expect(existsSync(repo.shard)).toBe(false)
  })
})

describe("a delete that replays the records of an older run", () => {
  it("does not take an old record of the mark as the mark: it marks and purges", async () => {
    const repo = await seedRepository(orgId)
    // A durable workflow replays each recorded step by its name. An older run
    // recorded a truthy result under the old name of the mark.
    const replayed: string[] = []
    const result = await deleteRepositoryWithCodesearchData(
      { orgId, repositoryId: repo.id },
      <T>(name: string, run: () => Promise<T>) => {
        // The one old record: `true` under the old name of the mark.
        if (name === "mark-unindexing") {
          replayed.push(name)
          return Promise.resolve(true as T)
        }
        return run()
      },
    )
    expect(replayed).toEqual([])
    expect(result).toEqual({ found: true, deleted: true })
    expect(await readRepository(orgId, repo.id)).toBeNull()
    expect(existsSync(repo.file)).toBe(false)
  })
})

// A change of the subject that a codesearch route requires ships in two
// releases (apps/codesearch/docs/indexing-operations.md). This contract pins
// the subject of each backend client to its route: a client that signs
// another subject gets 403 here, and CI fails.
describe("the subject that the backend signs for each codesearch write route", () => {
  it("is the subject that the route requires", async () => {
    const repo = await seedRepository(orgId)
    const statuses: Array<[string, number]> = []
    codesearch.use(
      http.all("http://codesearch.test/*", async ({ request }) => {
        const response = await forwardToCodesearch(request)
        statuses.push([
          `${request.method} ${new URL(request.url).pathname}`,
          response.status,
        ])
        return response
      }),
    )
    const auth = { orgId, repositoryId: repo.id }
    // Each call reaches the route; a phase may then fail on the missing
    // clone, which is not the subject.
    const settle = (call: Promise<unknown>) => call.catch(() => undefined)
    await settle(codesearchIndexCloneCheckout(auth, {}))
    await settle(codesearchIndexZoekt(auth))
    await settle(
      codesearchIndexDetectLanguages(auth, {
        ingestMode: "full",
        changedPaths: [],
        deletedPaths: [],
        renames: [],
      }),
    )
    await settle(codesearchIndexScipLang(auth, "typescript", ["typescript"]))
    await settle(codesearchIndexMergeScip(auth, ["typescript"]))
    // An old checkout of a revision that no run uses: the collection asks
    // codesearch to delete it (`checkouts/delete`).
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
    await withOrgDbContext(orgId, (db) =>
      db.insert(repositoryCheckouts).values({
        id: `checkout_old_${repo.id}`,
        orgId,
        repositoryId: repo.id,
        checkoutKey: `rev:${"a".repeat(40)}`,
        createdAt: twoHoursAgo,
        updatedAt: twoHoursAgo,
      }),
    )
    await collectRepositoryCheckouts({
      orgId,
      repositoryId: repo.id,
      liveShas: [],
    })
    await sweepRepositoryDisk(orgId, repo.id, [])
    await deleteRepositoryWithCodesearchData({ orgId, repositoryId: repo.id })

    const routes = statuses.map(([route]) => route.replace(repo.id, "{repoId}"))
    for (const route of [
      "POST /{repoId}/index/clone-checkout",
      "GET /{repoId}/index/clone-checkout",
      "POST /{repoId}/index/zoekt",
      "POST /{repoId}/index/detect-languages",
      "POST /{repoId}/index/scip/typescript",
      "GET /{repoId}/index/scip/typescript",
      "POST /{repoId}/index/merge-scip",
      "GET /{repoId}/index/merge-scip",
      "POST /{repoId}/checkouts/delete",
      "POST /{repoId}/checkouts/sweep",
      "POST /{repoId}/purge",
    ])
      expect(routes, route).toContain(route)
    expect(statuses.filter(([, status]) => status === 403)).toEqual([])
  }, 60_000)
})
