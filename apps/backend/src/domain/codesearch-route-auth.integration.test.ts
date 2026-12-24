import { mkdir, rm, stat, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { config } from "dotenv"
import { eq } from "drizzle-orm"
import { initLogger } from "evlog"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { signUpstreamJwt } from "../auth/upstreamJwt.js"
import { parseEnv } from "../config/env.js"
import { closeDb, initDb, withOrgDbContext } from "../db/client.js"
import { repositories } from "../db/schema/repositories.js"
import { repositoryCheckouts } from "../db/schema/repository_checkouts.js"
import { DEFAULT_CHECKOUT_KEY } from "../models/repositories.js"

// The codesearch routes that read the state of a repository, with the real
// codesearch app, the real database and the tokens of the backend signer. A
// token of another organization learns nothing of a repository.

const __dirname = fileURLToPath(new URL(".", import.meta.url))
config({ path: resolve(__dirname, "../../.env.local") })

// config/paths.js of codesearch reads these when it loads.
const { data } = await vi.hoisted(async () => {
  const { mkdtemp } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const data = await mkdtemp(join(tmpdir(), "codesearch-route-auth-"))
  vi.stubEnv("REPO_CACHE_DIR", join(data, "repo-cache"))
  vi.stubEnv("ZOEKT_INDEX_DIR", join(data, "zoekt-index"))
  return { data }
})

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`
const orgId = `org_test_cs_reads_${suffix}`
const otherOrgId = `org_test_cs_reads_other_${suffix}`
const sha = "a".repeat(40)

let codesearch: ReturnType<
  typeof import("../../../codesearch/src/app/app.js").createApp
>
let checkoutPath: (orgId: string, repoId: string, key: string) => string

async function token(claims: Parameters<typeof signUpstreamJwt>[0]["claims"]) {
  const env = parseEnv(process.env)
  return signUpstreamJwt({
    env,
    audience: env.AUTH_TOKEN_AUDIENCE_CODESEARCH ?? "codesearch",
    claims,
  })
}

const get = (path: string, bearer: string) =>
  codesearch.request(path, { headers: { Authorization: `Bearer ${bearer}` } })

const post = (path: string, bearer: string, body?: unknown) =>
  codesearch.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

let seeded = 0
/** A repository of `orgId` with a published checkout row. */
async function seedRepository() {
  seeded += 1
  // The ids of codesearch routes are base32: `repo_[a-z2-7]+`.
  const id = `repo_read${"b".repeat(seeded)}${suffix.toLowerCase().replace(/[^a-z2-7]/g, "a")}`
  await withOrgDbContext(orgId, async (db) => {
    await db.insert(repositories).values({
      id,
      orgId,
      name: id,
      gitUrl: `https://example.invalid/${id}.git`,
    })
    await db.insert(repositoryCheckouts).values({
      id: `checkout_${id}`,
      orgId,
      repositoryId: id,
      checkoutKey: DEFAULT_CHECKOUT_KEY,
    })
  })
  return id
}

beforeAll(async () => {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error("DATABASE_URL is required")
  if (!process.env.AUTH_SECRET) throw new Error("AUTH_SECRET is required")
  initDb(databaseUrl)
  // Silent, not disabled: a codesearch route reads the request logger.
  initLogger({ silent: true })
  await mkdir(join(data, "zoekt-index"), { recursive: true })
  const { createApp } = await import("../../../codesearch/src/app/app.js")
  const paths =
    await import("../../../codesearch/src/domain/repositories/paths.js")
  checkoutPath = paths.repoCheckoutPath
  codesearch = createApp({
    DATABASE_URL: databaseUrl,
    AUTH_SECRET: process.env.AUTH_SECRET,
    PORT: 0,
    NODE_ENV: "test",
  })
  // The real app owns its pool; this test-only route closes it at the end.
  codesearch.get("/__test/close", async (c) => {
    await c.get("db")?.$client.end()
    return c.text("closed")
  })
})

afterAll(async () => {
  await withOrgDbContext(orgId, (db) =>
    db.delete(repositories).where(eq(repositories.orgId, orgId)),
  )
  await codesearch.request("/__test/close")
  await closeDb()
  await rm(data, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

describe("the token checks of the codesearch routes of a repository", () => {
  /** The index token of the backend for `id`, in `org`. */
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
    const id = await seedRepository()
    const started = await post(
      `/${id}/index/scip/typescript`,
      await indexToken(orgId, id),
      { detectedLanguages: ["typescript"] },
    )
    expect(started.status).toBe(202)
    // The run has no checkout, so it fails. Its error holds no path in the
    // data of codesearch.
    const own = await settled(id, await indexToken(orgId, id))
    expect(own).toMatchObject({ status: 200, body: { status: "failed" } })
    // The error named a path in the data volume; the answer holds only its
    // placeholder.
    expect(JSON.stringify(own.body)).toContain("<data>")
    expect(JSON.stringify(own.body)).not.toContain(data)

    for (const bearer of [
      // A user of the organization.
      await token({ sub: "user_reader", orgId, principal: "user" }),
      // The read token of the backend for the repository.
      await token({ sub: `repo:${id}`, orgId, principal: "service" }),
      // A Workspace token that links the repository.
      await token({
        sub: `repo-index:${id}`,
        orgId,
        principal: "service",
        workspaceId: "ws_reader",
        workspaceRepositoryIds: [id],
      }),
      // A service token of another repository.
      await indexToken(orgId, "repo_other"),
    ]) {
      const response = await get(`/${id}/index/scip/typescript`, bearer)
      expect(response.status).toBe(403)
    }

    // The service token of another organization for the same repository id:
    // it learns nothing of the run, and it cannot start or clear a run in the
    // place of the run of this organization.
    const other = await indexToken(otherOrgId, id)
    const read = await get(`/${id}/index/scip/typescript`, other)
    expect(read.status).toBe(404)
    expect(await read.text()).not.toContain("failed")
    const start = await post(`/${id}/index/scip/typescript`, other, {
      detectedLanguages: ["typescript"],
    })
    expect(start.status).toBe(404)
    expect(await settled(id, await indexToken(orgId, id))).toEqual(own)
  })

  it("answers the tree of a repository only for its organization, also to the token of an ingestion run", async () => {
    const id = await seedRepository()
    // A checkout of that repository id under each organization.
    for (const [org, file] of [
      [orgId, "own.ts"],
      [otherOrgId, "other.ts"],
    ] as const) {
      const checkout = checkoutPath(org, id, `rev:${sha}`)
      await mkdir(checkout, { recursive: true })
      await writeFile(join(checkout, file), "x")
    }
    const ingestion = (org: string) =>
      token({
        sub: `repo:${id}`,
        orgId: org,
        principal: "service",
        repositoryRevisions: [{ repositoryId: id, sha }],
      })
    expect((await get(`/${id}/tree`, await ingestion(otherOrgId))).status).toBe(
      404,
    )
    const own = await get(`/${id}/tree`, await ingestion(orgId))
    expect(own.status).toBe(200)
    expect(await own.json()).toEqual({ paths: ["own.ts"] })
  })

  it("resolves a ref only for a Workspace token that links the repository", async () => {
    const id = await seedRepository()
    const resolveRef = async (claims: Parameters<typeof token>[0]) =>
      (
        await post(`/${id}/resolve-ref`, await token(claims), {
          branch: "main",
        })
      ).status
    const workspace = (linked: string[]) => ({
      sub: `repo:${linked[0]}`,
      orgId,
      principal: "service" as const,
      workspaceId: "ws_reader",
      workspaceRepositoryIds: linked,
    })
    expect(await resolveRef(workspace(["repo_other"]))).toBe(403)
    // The read back of a ref read (CTX-2068) has the same rule.
    const readBack = async (claims: Parameters<typeof token>[0]) =>
      (await get(`/${id}/resolve-ref?branch=main`, await token(claims))).status
    expect(await readBack(workspace(["repo_other"]))).toBe(403)
    expect(await readBack(workspace([id]))).toBe(404)
    // The remote does not exist, so a token that may resolve gets an error
    // of the resolve, not 403.
    expect(await resolveRef(workspace([id]))).not.toBe(403)
    expect(
      await resolveRef({ sub: `repo:${id}`, orgId, principal: "service" }),
    ).not.toBe(403)
  })

  it("refuses to purge a repository for a Workspace token, also one that links it", async () => {
    const id = await seedRepository()
    const checkout = checkoutPath(orgId, id, `rev:${sha}`)
    await mkdir(checkout, { recursive: true })
    const response = await post(
      `/${id}/purge`,
      await token({
        sub: `repo-purge:${id}`,
        orgId,
        principal: "service",
        workspaceId: "ws_reader",
        workspaceRepositoryIds: [id],
      }),
    )
    expect(response.status).toBe(403)
    await expect(stat(checkout)).resolves.toBeDefined()
  })

  it("purges a repository only for the purge token of that repository", async () => {
    const id = await seedRepository()
    const checkout = checkoutPath(orgId, id, `rev:${sha}`)
    await mkdir(checkout, { recursive: true })
    // The backend marks the row `unindexing` before it purges.
    await withOrgDbContext(orgId, (db) =>
      db
        .update(repositories)
        .set({ indexingStatus: "unindexing" })
        .where(eq(repositories.id, id)),
    )
    const purge = async (claims: Parameters<typeof token>[0]) => {
      const response = await post(`/${id}/purge`, await token(claims))
      return response.status === 200
        ? 200
        : { status: response.status, body: await response.json() }
    }
    for (const claims of [
      // The read token of another repository of the organization.
      { sub: "repo:repo_other", orgId, principal: "service" as const },
      // The read token of this repository.
      { sub: `repo:${id}`, orgId, principal: "service" as const },
      // The index token of this repository.
      { sub: `repo-index:${id}`, orgId, principal: "service" as const },
      // A user of the organization.
      { sub: "user_reader", orgId, principal: "user" as const },
      // The purge token of another repository.
      { sub: "repo-purge:repo_other", orgId, principal: "service" as const },
    ]) {
      expect(await purge(claims)).toEqual({
        status: 403,
        body: { error: "Access denied" },
      })
    }
    await expect(stat(checkout)).resolves.toBeDefined()
    expect(
      await purge({ sub: `repo-purge:${id}`, orgId, principal: "service" }),
    ).toBe(200)
    await expect(stat(checkout)).rejects.toThrow()
  })

  it("answers each route under /index only for the index token of that repository", async () => {
    const id = await seedRepository()
    // Each handler of the app with an `index` path segment. The one token
    // check is the middleware on `/:repoId/index/*`, so a handler that is
    // registered under another path fails here. Hono lists a route once for
    // each of its handlers.
    const routes = [
      ...new Set(
        codesearch.routes
          .filter(
            (route) =>
              route.method !== "ALL" && route.path.split("/").includes("index"),
          )
          .map((route) => `${route.method} ${route.path}`),
      ),
    ].sort()
    expect(routes).toEqual([
      "GET /:repoId/index/clone-checkout",
      "GET /:repoId/index/merge-scip",
      "GET /:repoId/index/scip/:lang",
      "GET /:repoId/index/zoekt",
      "POST /:repoId/index",
      "POST /:repoId/index/clone-checkout",
      "POST /:repoId/index/detect-languages",
      "POST /:repoId/index/merge-scip",
      "POST /:repoId/index/scip/:lang",
      "POST /:repoId/index/zoekt",
    ])
    for (const route of routes) {
      const [method, pattern = ""] = route.split(" ")
      expect(pattern.startsWith("/:repoId/index")).toBe(true)
      const path = pattern.replace(":repoId", id).replace(":lang", "typescript")
      for (const claims of [
        // The index token of another repository of the organization.
        { sub: "repo-index:repo_other", orgId, principal: "service" as const },
        // The read token of this repository.
        { sub: `repo:${id}`, orgId, principal: "service" as const },
        // A user of the organization.
        { sub: "user_reader", orgId, principal: "user" as const },
        // The purge token of this repository.
        { sub: `repo-purge:${id}`, orgId, principal: "service" as const },
      ]) {
        const bearer = await token(claims)
        const response =
          method === "GET"
            ? await get(path, bearer)
            : await post(path, bearer, {})
        expect([method, path, response.status, await response.json()]).toEqual([
          method,
          path,
          403,
          { error: "Access denied" },
        ])
      }
    }
    const write = async (
      path: string,
      body: unknown,
      claims: Parameters<typeof token>[0],
    ) => (await post(`/${id}/${path}`, await token(claims), body)).status
    // The index token of this repository passes the check; the phase then
    // fails on the missing checkout or the remote, not with 403.
    expect(
      await write(
        "index/zoekt",
        {},
        {
          sub: `repo-index:${id}`,
          orgId,
          principal: "service",
        },
      ),
    ).not.toBe(403)
  })
})
