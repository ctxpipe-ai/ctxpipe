import { createHmac } from "node:crypto"

import { OpenAPIHono } from "@hono/zod-openapi"
import { eq, sql } from "drizzle-orm"
import { contextStorage } from "hono/context-storage"
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest"

import { useMswServer } from "../../../../test/msw.js"
import type { AppEnv } from "../../../app/env.js"
import { parseEnv } from "../../../config/env.js"
import { getSystemDb, initDb, withOrgDbContext } from "../../../db/client.js"
import { repositories } from "../../../db/schema/repositories.js"
import { sourceSyncEvents } from "../../../db/schema/workspace_sources.js"
import { generateObjectId } from "../../../lib/id.js"
import {
  addBitbucketWebhookSecret,
  saveBitbucketConnection,
} from "../../../models/bitbucket-connector.js"
import { mergeBitbucketSourceEvents } from "../../../services/bitbucket/source-event.js"
import { usePlainGitNetwork } from "../../../services/git/plain-git-remote.js"
import { bitbucketApi } from "../../../test/bitbucket-api.js"
import { githubCoverage } from "../../../test/github-coverage.js"
import { createTestLogger } from "../../../test/hono-test-logger.js"
import { seedSourcesOrg } from "../../../test/workspace-sources-fixture.js"

const { handlers } = bitbucketApi()
useMswServer(...githubCoverage().handlers, ...handlers)

const secret = "a-made-up-webhook-secret"
type Org = Awaited<ReturnType<typeof seedSourcesOrg>>
let org: Org
let other: Org
let connectionId: string
let repositoryId: string
let restoreNetwork: () => void

const connect = (orgId: string) =>
  saveBitbucketConnection({
    orgId,
    env: parseEnv(process.env),
    accessToken: "token-1",
    repository: "acme/web",
  })

async function addRepository(orgId: string, gitUrl: string) {
  const id = generateObjectId("repo")
  await withOrgDbContext(orgId, (db) =>
    db.insert(repositories).values({ id, orgId, name: gitUrl, gitUrl }),
  )
  return id
}

async function deliver(
  payload: Record<string, unknown>,
  options: {
    secret?: string
    body?: string
    to?: string
    header?: string
  } = {},
) {
  // Loaded after DATABASE_URL is checked: the OpenWorkflow client connects on import.
  const { registerBitbucketWebhookRoute } = await import("./bitbucket.js")
  const app = new OpenAPIHono<AppEnv>()
  app.use(contextStorage())
  app.use("*", async (c, next) => {
    c.set("env", parseEnv(process.env))
    c.set("log", createTestLogger())
    await next()
  })
  registerBitbucketWebhookRoute(app)
  const body = JSON.stringify({
    repository: { full_name: "Acme/web" },
    ...payload,
  })
  const digest = createHmac("sha256", options.secret ?? secret)
    .update(body)
    .digest("hex")
  const response = await app.request(
    `/api/v1/webhook/bitbucket/${options.to ?? connectionId}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature": options.header ?? `sha256=${digest}`,
        // Not signed, so the route must not trust it.
        "x-event-key": "repo:push",
      },
      body: options.body ?? body,
    },
  )
  return response.status
}

const push = (name: string, type = "branch") => ({
  push: { changes: [{ new: { type, name } }] },
})
const pullRequest = (state: string, id = 7) => ({ pullrequest: { id, state } })

async function ingested() {
  const { rows } = await getSystemDb().execute(
    sql`select distinct input->>'repositoryId' as id from openworkflow.workflow_runs where workflow_name = 'repository-ingestion-orchestrator' and input->>'orgId' in (${org.orgId}, ${other.orgId})`,
  )
  return rows.map((row) => row.id)
}

async function queuedChanges() {
  const events = await withOrgDbContext(org.orgId, (db) =>
    db
      .select({ event: sourceSyncEvents.event })
      .from(sourceSyncEvents)
      .where(eq(sourceSyncEvents.connectionId, connectionId)),
  )
  return mergeBitbucketSourceEvents(events.map(({ event }) => event))?.changes
}

const clear = async () => {
  await getSystemDb().execute(
    sql`delete from openworkflow.workflow_runs where input->>'orgId' in (${org.orgId}, ${other.orgId})`,
  )
  await withOrgDbContext(org.orgId, (db) =>
    db
      .delete(sourceSyncEvents)
      .where(eq(sourceSyncEvents.connectionId, connectionId)),
  )
}

beforeAll(async () => {
  org = await seedSourcesOrg("bitbucket_webhook")
  other = await seedSourcesOrg("bitbucket_webhook_other")
  const remote = await org.gitRepository()
  await remote.commit({ "README.md": "web" })
  restoreNetwork = usePlainGitNetwork({
    lookup: async () => [{ address: "104.192.142.24" }],
    gitConfig: [
      [`url.${remote.dir}.insteadOf`, "https://bitbucket.org/acme/web"],
      ["protocol.file.allow", "always"],
    ],
  })
  connectionId = (await connect(org.orgId)) ?? ""
  await addBitbucketWebhookSecret({
    orgId: org.orgId,
    connectionId,
    env: parseEnv(process.env),
    path: "Acme/web",
    secret,
  })
  repositoryId = await addRepository(
    org.orgId,
    "https://bitbucket.org/acme/web",
  )
  // The same repository in another organization gets nothing from this webhook.
  await addRepository(other.orgId, "https://bitbucket.org/acme/web")
})
beforeEach(clear)
afterAll(async () => {
  restoreNetwork?.()
  await clear()
  for (const seeded of [org, other]) {
    initDb(process.env.DATABASE_URL ?? "")
    await seeded?.cleanup()
  }
})

it("ingests the repository of its own organization after a push to the default branch only", async () => {
  expect(await deliver(push("feature/one"))).toBe(200)
  expect(await deliver(push("main", "tag"))).toBe(200)
  expect(await deliver({ push: { changes: [{ new: null }] } })).toBe(200)
  expect(await ingested()).toEqual([])
  expect(await deliver(push("main"))).toBe(200)
  expect(await ingested()).toEqual([repositoryId])
})

it("queues a merged or declined pull request, and nothing for an open one", async () => {
  expect(await deliver(pullRequest("OPEN", 5))).toBe(200)
  expect(await queuedChanges()).toEqual([])
  expect(await deliver(pullRequest("MERGED", 7))).toBe(200)
  expect(await deliver(pullRequest("DECLINED", 8))).toBe(200)
  expect(await deliver(pullRequest("MERGED", 7))).toBe(200)
  expect(await queuedChanges()).toEqual([
    { repository: "acme/web", id: 7 },
    { repository: "acme/web", id: 8 },
  ])
  expect(await ingested()).toEqual([])
})

it("refuses a wrong secret, a changed body, a missing signature and an unknown connection alike", async () => {
  const merged = pullRequest("MERGED")
  expect(await deliver(merged, { secret: "wrong-webhook-secret" })).toBe(401)
  expect(await deliver(merged, { body: "{}" })).toBe(401)
  expect(await deliver(merged, { header: "" })).toBe(401)
  expect(await deliver(merged, { to: "con_unknown" })).toBe(401)
  // Each connection accepts only its own secret, for the same repository too.
  for (const { orgId } of [org, other]) {
    const to = (await connect(orgId)) ?? ""
    const own = `the-secret-of-${to}`
    await addBitbucketWebhookSecret({
      orgId,
      connectionId: to,
      env: parseEnv(process.env),
      path: "acme/web",
      secret: own,
    })
    expect(await deliver(merged, { to, secret: own })).toBe(200)
    expect(await deliver(merged, { to })).toBe(401)
    expect(await deliver(merged, { secret: own })).toBe(401)
  }
  expect(await queuedChanges()).toEqual([])
})

it("refuses an event of another repository than the one of the secret", async () => {
  expect(
    await deliver({
      ...pullRequest("MERGED"),
      repository: { full_name: "acme/web-admin" },
    }),
  ).toBe(403)
  expect(await queuedChanges()).toEqual([])
})
