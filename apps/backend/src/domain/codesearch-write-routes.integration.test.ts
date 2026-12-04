import { existsSync } from "node:fs"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { config } from "dotenv"
import { inArray } from "drizzle-orm"
import { initLogger } from "evlog"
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
import { closeDb, initDb, withOrgDbContext } from "../db/client.js"
import { repositories } from "../db/schema/repositories.js"

// The codesearch routes that change the data of a repository, with the real
// codesearch app, the real database and the tokens of the backend signer.
// Each change of data needs a service token whose subject names the
// operation and the repository, with no Workspace scope.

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
  return { data }
})

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`
const orgId = `org_test_cs_writes_${suffix}`
const otherOrgId = `org_test_cs_writes_other_${suffix}`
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

beforeAll(async () => {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error("DATABASE_URL is required")
  if (!process.env.AUTH_SECRET) throw new Error("AUTH_SECRET is required")
  initDb(databaseUrl)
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
  const { runDirect } =
    await import("../../../codesearch/src/test/directSandbox.js")
  const paths = await import("../../../codesearch/src/config/paths.js")
  scopeDir = paths.repositoryScopeDir
  app = createApp(
    {
      DATABASE_URL: databaseUrl,
      AUTH_SECRET: process.env.AUTH_SECRET,
      PORT: 0,
      NODE_ENV: "test",
    },
    { sandbox: runDirect },
  )
})

beforeEach(async () => {
  await mkdir(scopeDir(orgId, target), { recursive: true })
  await writeFile(marker(), "data")
})

afterAll(async () => {
  await withOrgDbContext(orgId, (db) =>
    db.delete(repositories).where(inArray(repositories.id, [target, linked])),
  )
  await closeDb()
  await rm(data, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

describe("the purge of a repository", () => {
  const body = { zoektRepoId: 7 }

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

  it("keeps the data of the repository for a purge token of another organization", async () => {
    // The backend purges after it deletes the row, and codesearch cannot see
    // a row of another organization: it cannot tell this token from the
    // purge of a deleted repository. The purge removes only the data under
    // the organization of the token, so the data of this repository stays.
    const response = await post(
      `/${target}/purge`,
      await token({
        sub: `repo-purge:${target}`,
        orgId: otherOrgId,
        principal: "service",
      }),
      body,
    )
    expect(response.status).toBe(200)
    expect(existsSync(marker())).toBe(true)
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
