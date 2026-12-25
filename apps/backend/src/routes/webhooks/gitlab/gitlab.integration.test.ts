import { createHmac } from "node:crypto"

import { OpenAPIHono } from "@hono/zod-openapi"
import { sql } from "drizzle-orm"
import { contextStorage } from "hono/context-storage"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import type { AppEnv } from "../../../app/env.js"
import { parseEnv } from "../../../config/env.js"
import { getSystemDb, initDb, withOrgDbContext } from "../../../db/client.js"
import { repositories } from "../../../db/schema/repositories.js"
import { generateObjectId } from "../../../lib/id.js"
import {
  addGitlabSigningToken,
  getGitlabConnectionConfig,
  markGitlabConnectionRevoked,
  saveGitlabConnection,
} from "../../../models/gitlab-connector.js"
import { createTestLogger } from "../../../test/hono-test-logger.js"
import { seedSourcesOrg } from "../../../test/workspace-sources-fixture.js"

const signingToken = `whsec_${Buffer.alloc(32, 7).toString("base64")}`
let org: Awaited<ReturnType<typeof seedSourcesOrg>>
let other: Awaited<ReturnType<typeof seedSourcesOrg>>
let connectionId: string
let repositoryId: string

async function addRepository(orgId: string, gitUrl: string) {
  const id = generateObjectId("repo")
  await withOrgDbContext(orgId, (db) =>
    db.insert(repositories).values({ id, orgId, name: gitUrl, gitUrl }),
  )
  return id
}

async function push(
  change: {
    project?: string
    ref?: string
    kind?: string
    token?: string
    connectionId?: string
  } = {},
) {
  // Loaded after DATABASE_URL is checked: the OpenWorkflow client connects on import.
  const { registerGitlabWebhookRoute } = await import("./gitlab.js")
  const app = new OpenAPIHono<AppEnv>()
  app.use(contextStorage())
  app.use("*", async (c, next) => {
    c.set("env", parseEnv(process.env))
    c.set("log", createTestLogger())
    await next()
  })
  registerGitlabWebhookRoute(app)
  const body = JSON.stringify({
    object_kind: change.kind ?? "push",
    ref: change.ref ?? "refs/heads/main",
    project: {
      path_with_namespace: change.project ?? "Acme/platform/web",
      default_branch: "main",
    },
  })
  const id = crypto.randomUUID()
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = createHmac(
    "sha256",
    Buffer.from((change.token ?? signingToken).slice(6), "base64"),
  )
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64")
  const response = await app.request(
    `/api/v1/webhook/gitlab/${change.connectionId ?? connectionId}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": `v1,${signature}`,
      },
      body,
    },
  )
  return response.status
}

/** The repositories that an ingestion started for, in both organizations. */
async function ingested() {
  const result = await getSystemDb().execute(
    sql`select distinct input->>'repositoryId' as id from openworkflow.workflow_runs where workflow_name = 'repository-ingestion-orchestrator' and input->>'orgId' in (${org.orgId}, ${other.orgId})`,
  )
  return result.rows.map((row) => (row as { id: string }).id)
}

describe("GitLab webhook (Postgres)", () => {
  beforeAll(async () => {
    org = await seedSourcesOrg("gitlab_hook")
    other = await seedSourcesOrg("gitlab_hook_other")
    const env = parseEnv(process.env)
    connectionId =
      (await saveGitlabConnection({
        orgId: org.orgId,
        env,
        accessToken: "glpat-fixture",
        tokenName: "ctxpipe",
        tokenExpiresAt: null,
      })) ?? ""
    await addGitlabSigningToken({
      orgId: org.orgId,
      connectionId,
      env,
      signingToken,
    })
    repositoryId = await addRepository(
      org.orgId,
      "https://gitlab.com/acme/platform/web",
    )
    await addRepository(other.orgId, "https://gitlab.com/acme/platform/web")
    await addRepository(other.orgId, "https://gitlab.com/globex/api")
  })

  afterAll(async () => {
    for (const seeded of [org, other]) {
      if (!seeded) continue
      await getSystemDb().execute(
        sql`delete from openworkflow.workflow_runs where input->>'orgId' = ${seeded.orgId}`,
      )
      await getSystemDb().execute(
        sql`delete from connection_directory where org_id = ${seeded.orgId}`,
      )
    }
    await org?.cleanup()
    // A cleanup closes the pool, so open it again for the next one.
    initDb(process.env.DATABASE_URL ?? "")
    await other?.cleanup()
    const { closeOpenWorkflowClient } =
      await import("../../../openworkflow/client.js")
    await closeOpenWorkflowClient()
  })

  it("refuses a delivery with another signing token, or for an unknown connection", async () => {
    expect(
      await push({
        token: `whsec_${Buffer.alloc(32, 8).toString("base64")}`,
      }),
    ).toBe(401)
    expect(await push({ connectionId: "con_unknown" })).toBe(401)
    expect(await ingested()).toEqual([])
  })

  it("starts nothing for another branch, another event, or a repository of another organization", async () => {
    expect(await push({ ref: "refs/heads/feature" })).toBe(200)
    expect(await push({ kind: "pipeline" })).toBe(200)
    expect(await push({ project: "globex/api" })).toBe(200)
    expect(await ingested()).toEqual([])
  })

  it("starts the ingestion of the repository of its own organization after a push to the default branch, also with a revoked token", async () => {
    const config = await getGitlabConnectionConfig(org.orgId, connectionId)
    await markGitlabConnectionRevoked({
      orgId: org.orgId,
      connectionId,
      accessTokenEnc: config?.accessTokenEnc ?? "",
    })
    expect(await push()).toBe(200)
    expect(await ingested()).toEqual([repositoryId])
  })
})
