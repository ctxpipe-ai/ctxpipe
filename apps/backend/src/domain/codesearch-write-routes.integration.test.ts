import { existsSync } from "node:fs"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { config } from "dotenv"
import { and, eq, inArray } from "drizzle-orm"
import { initLogger } from "evlog"
import { http, HttpResponse } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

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
} from "../models/repository-ingestion-requests.js"
import { ow } from "../openworkflow/client.js"
import { repositoryDeletion } from "../openworkflow/workflows/repository-deletion.js"
import { repositoryIngestionOrchestrator } from "../openworkflow/workflows/repository-ingestion-orchestrator.js"
import {
  deleteRepositoryWithCodesearchData,
  purgeOrgDataBeforeAuthDelete,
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

async function token(claims: Parameters<typeof signUpstreamJwt>[0]["claims"]) {
  const env = parseEnv(process.env)
  return signUpstreamJwt({
    env,
    audience: env.AUTH_TOKEN_AUDIENCE_CODESEARCH ?? "codesearch",
    claims,
  })
}

function post(path: string, bearer: string, body: unknown) {
  return app.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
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
  return { id, file }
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

const codesearch = setupServer(
  http.post("http://codesearch.test/:repoId/purge", ({ request }) =>
    app.request(new URL(request.url).pathname, {
      method: "POST",
      headers: request.headers,
      body: request.body,
      duplex: "half",
    } as RequestInit),
  ),
)

beforeAll(async () => {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error("DATABASE_URL is required")
  if (!process.env.AUTH_SECRET) throw new Error("AUTH_SECRET is required")
  initDb(databaseUrl)
  codesearch.listen({ onUnhandledFrame: "error" })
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
  codesearch.close()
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
  const body = { zoektRepoId: 7 }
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
    const response = await post(`/${target}/purge`, await token(claims()), body)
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
        body,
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
      body,
    )
    expect(response.status).toBe(200)
    expect(existsSync(marker())).toBe(false)
  })
})

describe("the index and GC routes of a repository", () => {
  const routes = [
    { path: "index", body: { targetHash: sha } },
    { path: "index/clone-checkout", body: { targetHash: sha } },
    { path: "index/zoekt", body: {} },
    { path: "index/detect-languages", body: { ingestMode: "full" } },
    {
      path: "index/scip/typescript",
      body: { detectedLanguages: ["typescript"] },
    },
    { path: "index/merge-scip", body: { detectedLanguages: [] } },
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
        expect({ path, sub: claims.sub, status: response.status }).toEqual({
          path,
          sub: claims.sub,
          status: 403,
        })
      }
      expect(existsSync(marker())).toBe(true)
      // The token of the backend for the operation passes the check.
      const operation = path.startsWith("checkouts") ? "repo-gc" : "repo-index"
      const response = await post(
        `/${target}/${path}`,
        await token({
          sub: `${operation}:${target}`,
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
      step: { run: (_: unknown, work: () => unknown) => work() } as never,
      version: null,
      run: { id: `run_${repo.id}` } as never,
    })
    expect(result).toMatchObject({ deleted: true })
    expect(await readRepository(deletedOrgId, repo.id)).toBeNull()
    expect(existsSync(repo.file)).toBe(false)
  })

  it("the delete of an organization removes each row and its codesearch data", async () => {
    const repos = [
      await seedRepository(deletedOrgId),
      await seedRepository(deletedOrgId),
    ]
    await purgeOrgDataBeforeAuthDelete(deletedOrgId)
    for (const repo of repos) {
      expect(await readRepository(deletedOrgId, repo.id)).toBeNull()
      expect(existsSync(repo.file)).toBe(false)
    }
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

    expect(
      await deleteRepositoryWithCodesearchData({
        orgId,
        repositoryId: repo.id,
      }),
    ).toEqual({ found: true, deleted: true })
    expect(await readRepository(orgId, repo.id)).toBeNull()
    expect(existsSync(repo.file)).toBe(false)
  })
})

describe("a delete that replays the records of an older run", () => {
  it("does not take an old record of the mark as the mark: it marks and purges", async () => {
    const repo = await seedRepository(orgId)
    // A durable workflow replays each recorded step by its name. An older run
    // recorded a truthy result under the old name of the mark.
    const records: Record<string, unknown> = {
      "mark-unindexing": { found: true, zoektRepoId: null },
    }
    const result = await deleteRepositoryWithCodesearchData(
      { orgId, repositoryId: repo.id },
      async (name, run) =>
        name in records
          ? (records[name] as Awaited<ReturnType<typeof run>>)
          : run(),
    )
    expect(result).toEqual({ found: true, deleted: true })
    expect(await readRepository(orgId, repo.id)).toBeNull()
    expect(existsSync(repo.file)).toBe(false)
  })
})

describe("an ingestion that activates during a delete", () => {
  it("leaves the mark of the delete, and the delete removes the row and the data", async () => {
    const repo = await seedRepository(orgId)
    const input = { orgId, repositoryId: repo.id }
    const request = await prepareRepositoryIngestionRequest(input)
    // A pending run: no worker of this test claims it.
    const owner = await ow.runWorkflow(
      repositoryIngestionOrchestrator.spec,
      { ...input, requestId: request.requestId },
      { idempotencyKey: request.requestId },
    )
    try {
      const result = await deleteRepositoryWithCodesearchData(
        input,
        async (name, run) => {
          // The pending ingestion activates after the mark, before the purge.
          if (name === "purge-codesearch") {
            await activateRepositoryIngestionRequest(
              { ...input, requestId: request.requestId },
              owner.workflowRun.id,
            )
            expect(await readRepository(orgId, repo.id)).toEqual({
              indexingStatus: "unindexing",
            })
          }
          return run()
        },
      )
      expect(result).toEqual({ found: true, deleted: true })
      expect(await readRepository(orgId, repo.id)).toBeNull()
      expect(existsSync(repo.file)).toBe(false)
    } finally {
      await owner.cancel().catch(() => undefined)
    }
  })
})

describe("the read routes of a repository", () => {
  function get(path: string, bearer: string) {
    return app.request(path, {
      headers: { Authorization: `Bearer ${bearer}` },
    })
  }

  const indexToken = (org: string, id: string) =>
    token({ sub: `repo-index:${id}`, orgId: org, principal: "service" })

  /** The status of a SCIP run, when it is no longer running. */
  async function settled(id: string, bearer: string) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await get(`/${id}/index/scip/typescript`, bearer)
      const body = (await response.json()) as { status?: string }
      if (body.status !== "running") return { status: response.status, body }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error("the SCIP run did not settle")
  }

  it("keeps the status of a SCIP run in the organization of the run", async () => {
    const repo = await seedRepository(orgId)
    const started = await post(
      `/${repo.id}/index/scip/typescript`,
      await indexToken(orgId, repo.id),
      { detectedLanguages: ["typescript"] },
    )
    expect(started.status).toBe(202)
    // The run has no checkout, so it fails. Its error holds no path in the data of codesearch.
    const own = await settled(repo.id, await indexToken(orgId, repo.id))
    expect(own).toMatchObject({ status: 200, body: { status: "failed" } })
    expect(JSON.stringify(own.body)).not.toContain(data)

    for (const bearer of [
      // A token that can only read the repository.
      await token({ sub: `repo:${repo.id}`, orgId, principal: "service" }),
      // A user of the organization.
      await token({ sub: "user_reader", orgId, principal: "user" }),
    ]) {
      const response = await get(`/${repo.id}/index/scip/typescript`, bearer)
      expect(response.status).toBe(403)
    }

    // The index token of another organization for the same repository id: it learns nothing of the run, and it
    // cannot start or clear a run in the place of the run of this organization.
    const other = await indexToken(otherOrgId, repo.id)
    const read = await get(`/${repo.id}/index/scip/typescript`, other)
    expect(read.status).toBe(404)
    expect(await read.text()).not.toContain("failed")
    const start = await post(`/${repo.id}/index/scip/typescript`, other, {
      detectedLanguages: ["typescript"],
    })
    expect(start.status).toBe(404)
    expect(await settled(repo.id, await indexToken(orgId, repo.id))).toEqual(
      own,
    )
  })

  it("answers the tree of a repository only for its organization, also to the token of an ingestion run", async () => {
    const repo = await seedRepository(orgId)
    const { repoCheckoutPath } =
      await import("../../../codesearch/src/domain/repositories/paths.js")
    // A checkout of that repository id under the other organization.
    const checkout = repoCheckoutPath(otherOrgId, repo.id, `rev:${sha}`)
    await mkdir(checkout, { recursive: true })
    await writeFile(join(checkout, "file.ts"), "x")
    const other = await token({
      sub: `repo:${repo.id}`,
      orgId: otherOrgId,
      principal: "service",
      repositoryRevisions: [{ repositoryId: repo.id, sha }],
    })
    expect((await get(`/${repo.id}/tree`, other)).status).toBe(404)
    const own = await token({
      sub: `repo:${repo.id}`,
      orgId,
      principal: "service",
      repositoryRevisions: [{ repositoryId: repo.id, sha }],
    })
    // The checkout of the organization of the repository answers with its files.
    const ownCheckout = repoCheckoutPath(orgId, repo.id, `rev:${sha}`)
    await mkdir(ownCheckout, { recursive: true })
    await writeFile(join(ownCheckout, "own.ts"), "x")
    const ownTree = await get(`/${repo.id}/tree`, own)
    expect(ownTree.status).toBe(200)
    expect(await ownTree.json()).toEqual({ paths: ["own.ts"] })
  })
})
