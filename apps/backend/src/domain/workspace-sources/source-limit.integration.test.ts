import { trace } from "@opentelemetry/api"
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node"
import { eq } from "drizzle-orm"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { withOrgIdContext } from "../../auth/withAuth.js"
import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import {
  repositories,
  repositoryIngestionRequests,
} from "../../db/schema/repositories.js"
import { workspaceSources } from "../../db/schema/workspace_sources.js"
import { setOrgFeature } from "../../models/org-features.js"
import {
  getOrganizationPlan,
  isIngestionPaused,
  storeOrganizationPlan,
} from "../../models/organization-plan.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { turnBillingOn } from "../../test/billing-plan.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
let project: typeof import("./project.js").projectWorkspaceSources
let applySourceLimit: typeof import("./source-limit.js").applySourceLimit
let enqueueIngestion: typeof import("../../openworkflow/enqueue-repository-ingestion.js").enqueueRepositoryIngestionWorkflow

const exporter = new InMemorySpanExporter()
const provider = new NodeTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
})

/** The text of each SQL statement of `run`, from the database spans. */
async function statementsOf(run: () => Promise<unknown>): Promise<string[]> {
  exporter.reset()
  await trace
    .getTracer("ctxpipe-backend")
    .startActiveSpan("test", (span) => run().finally(() => span.end()))
  return exporter
    .getFinishedSpans()
    .map((span) => String(span.attributes["db.query.text"] ?? ""))
}

beforeAll(async () => {
  provider.register()
  seed = await seedSourcesOrg("wsrc_limit")
  // The OpenWorkflow client connects on import.
  ;({ projectWorkspaceSources: project } = await import("./project.js"))
  ;({ applySourceLimit } = await import("./source-limit.js"))
  ;({ enqueueRepositoryIngestionWorkflow: enqueueIngestion } =
    await import("../../openworkflow/enqueue-repository-ingestion.js"))
})

beforeEach(async () => {
  await turnBillingOn(seed.orgId)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await withOrgDbContext(seed.orgId, (db) =>
    db.delete(workspaceSources).where(eq(workspaceSources.orgId, seed.orgId)),
  )
  await setLimit(null)
})

afterAll(async () => {
  const { closeOpenWorkflowClient } =
    await import("../../openworkflow/client.js")
  await closeOpenWorkflowClient()
  await seed.cleanup()
  await provider.shutdown()
})

const inOrg = <T>(run: () => Promise<T>) =>
  withOrgIdContext({ id: seed.orgId, slug: seed.orgId }, run)

/** Set the plan; `null` is an organization with no plan. */
const setLimit = (sourceLimit: number | null) =>
  storeOrganizationPlan(seed.orgId, {
    ref: null,
    plan:
      sourceLimit === null
        ? null
        : { name: "Blue", sourceLimit, state: "active" },
    asOf: new Date(),
  })

const gitUrl = (name: string) => `https://git.example.org/team/${name}`
const gitFile = (name: string, path = name) => ({
  path: `sources/git/git.example.org/${path}.md`,
  text: `---\nprovider: git\nurl: ${gitUrl(name)}\n---\n`,
})

let revision = 0
/** Project the source files of one commit, as hydrate does. */
const commit = (
  workspaceId: string,
  files: ReadonlyArray<{ path: string; text: string }>,
) =>
  inOrg(() =>
    project({
      orgId: seed.orgId,
      workspaceId,
      generation: 1,
      remote: seed.remote,
      revision: String(++revision).padStart(40, "0"),
      text: null,
      files,
      env: parseEnv(process.env),
    }),
  )

/** The status of each source of a Workspace, by the name of its file. */
const statuses = async (workspaceId: string) =>
  Object.fromEntries(
    (await listWorkspaceSourceRows({ orgId: seed.orgId, workspaceId })).map(
      (row) => [
        row.sourceKey.replace(/^.*\/|\.md$/g, ""),
        row.status as string,
      ],
    ),
  )

const requestedUrls = async () =>
  (
    await withOrgDbContext(seed.orgId, (db) =>
      db
        .select({ url: repositoryIngestionRequests.repositoryUrl })
        .from(repositoryIngestionRequests),
    )
  ).map((row) => row.url)

describe("the source limit of a plan (Postgres)", () => {
  it("does not ingest a source over the limit that came with a commit, and says why", async () => {
    await setLimit(2)
    const first = await seed.addWorkspace("limit-first")
    const second = await seed.addWorkspace("limit-second")
    await commit(first, [gitFile("a1")])
    // The limit counts the sources of all Workspaces together.
    await commit(second, [gitFile("a2")])
    const projected = await commit(second, [gitFile("a2"), gitFile("a3")])

    expect(await statuses(first)).toEqual({ a1: "ok" })
    expect(await statuses(second)).toEqual({ a2: "ok", a3: "over_limit" })
    const [stopped] = projected.added
    expect(stopped).toMatchObject({
      status: "over_limit",
      statusDetail: expect.stringContaining("no room for this source"),
    })
    // Hydrate starts no backfill of it.
    expect(projected).toMatchObject({ overLimit: [gitUrl("a3")] })
    const requested = await requestedUrls()
    expect(requested).toContain(gitUrl("a2"))
    expect(requested).not.toContain(gitUrl("a3"))

    // A push to the repository, or a click on re-index, starts nothing too.
    const [repository] = await withOrgDbContext(seed.orgId, (db) =>
      db
        .insert(repositories)
        .values({
          id: `repo_a3_${seed.suffix}`,
          orgId: seed.orgId,
          name: "a3",
          gitUrl: gitUrl("a3"),
        })
        .returning({ id: repositories.id }),
    )
    expect(
      await enqueueIngestion(
        { orgId: seed.orgId, repositoryId: repository?.id ?? "" },
        { error: () => undefined },
      ),
    ).toEqual({ refused: "over_limit" })
  })

  it("keeps the oldest sources, also when a file moves", async () => {
    await setLimit(1)
    const workspaceId = await seed.addWorkspace("limit-move")
    await commit(workspaceId, [gitFile("b1", "z-first")])
    await commit(workspaceId, [gitFile("b1", "z-first"), gitFile("b2")])
    expect(await statuses(workspaceId)).toEqual({
      "z-first": "ok",
      b2: "over_limit",
    })
    await commit(workspaceId, [gitFile("b1", "moved"), gitFile("b2")])
    expect(await statuses(workspaceId)).toEqual({
      moved: "ok",
      b2: "over_limit",
    })
  })

  it("stops the newest sources when the limit goes down, and deletes nothing", async () => {
    const workspaceId = await seed.addWorkspace("limit-down")
    await setLimit(3)
    await commit(workspaceId, [gitFile("c1")])
    await commit(workspaceId, [gitFile("c1"), gitFile("c2")])
    const before = await listWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId,
    })
    await setLimit(1)
    await inOrg(() => applySourceLimit(seed.orgId))
    expect(await statuses(workspaceId)).toEqual({ c1: "ok", c2: "over_limit" })
    // The pins stay, so the code that ctxpipe read before stays readable.
    const after = await listWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId,
    })
    expect(after.map((row) => row.state)).toEqual(
      before.map((row) => row.state),
    )
  })

  it("starts the oldest waiting source again, also at a commit that it already ingested", async () => {
    await setLimit(1)
    const workspaceId = await seed.addWorkspace("limit-up")
    await commit(workspaceId, [gitFile("d1")])
    await commit(workspaceId, [gitFile("d1"), gitFile("d2")])
    await commit(workspaceId, [gitFile("d1"), gitFile("d2"), gitFile("d3")])
    // ctxpipe ingested d2 at an earlier time, before the limit went down.
    await withOrgDbContext(seed.orgId, (db) =>
      db.insert(repositories).values({
        id: `repo_d2_${seed.suffix}`,
        orgId: seed.orgId,
        name: "d2",
        gitUrl: gitUrl("d2"),
        lastIngestedHash: "d".repeat(40),
      }),
    )
    await commit(workspaceId, [gitFile("d2"), gitFile("d3")])
    expect(await statuses(workspaceId)).toEqual({ d2: "ok", d3: "over_limit" })
    const requested = await requestedUrls()
    expect(requested).toContain(gitUrl("d2"))
    expect(requested).not.toContain(gitUrl("d3"))
  })

  it("keeps the need for the missed commits until their ingestion is requested", async () => {
    await setLimit(0)
    const workspaceId = await seed.addWorkspace("limit-missed")
    await commit(workspaceId, [gitFile("f1")])
    const missed = async () =>
      (await listWorkspaceSourceRows({ orgId: seed.orgId, workspaceId })).map(
        (row) => row.missedChanges,
      )
    expect(await missed()).toEqual([true])
    await setLimit(1)
    await commit(workspaceId, [gitFile("f1")])
    expect(await requestedUrls()).toContain(gitUrl("f1"))
    expect(await missed()).toEqual([false])
  })

  it("gives the place of a source with a removed connection to the next source", async () => {
    await setLimit(1)
    const lost = await seed.addWorkspace("limit-lost")
    const waiting = await seed.addWorkspace("limit-waiting")
    const connectionId = await seed.addConnection("slack")
    await replaceWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId: lost,
      revision: "0".repeat(40),
      rows: [
        {
          sourceKey: "sources/slack/eng.md",
          provider: "slack",
          connectionId,
          scope: { channels: ["C0ENG0001"] },
          status: "ok",
          statusDetail: null,
        },
      ],
    })
    await commit(waiting, [gitFile("g1")])
    expect(await statuses(lost)).toEqual({ eng: "ok" })
    expect(await statuses(waiting)).toEqual({ g1: "over_limit" })
    await seed.removeConnection(connectionId)
    await commit(waiting, [gitFile("g1")])
    expect(await statuses(waiting)).toEqual({ g1: "ok" })
  })

  it("applies one limit to Workspaces that project at the same time", async () => {
    await setLimit(2)
    const ids = await Promise.all(
      ["one", "two", "three", "four"].map((name) =>
        seed.addWorkspace(`limit-race-${name}`),
      ),
    )
    await Promise.all(ids.map((id, i) => commit(id, [gitFile(`h${i}`)])))
    const all = (await Promise.all(ids.map(statuses))).flatMap(Object.values)
    expect(all.sort()).toEqual(["ok", "ok", "over_limit", "over_limit"])
  })

  it("applies no stored limit and no stored pause while the flag of the organization is off", async () => {
    await setOrgFeature(seed.orgId, "billing", "off")
    const plan = {
      name: "Blue",
      sourceLimit: 1,
      state: "ingestion_paused",
    } as const
    expect(
      await storeOrganizationPlan(seed.orgId, {
        ref: null,
        plan,
        asOf: new Date(),
      }),
    ).toMatchObject({ plan })
    const workspaceId = await seed.addWorkspace("limit-flag")
    await commit(workspaceId, [gitFile("i1"), gitFile("i2")])
    expect(await statuses(workspaceId)).toEqual({ i1: "ok", i2: "ok" })
    expect(await isIngestionPaused(seed.orgId)).toBe(false)
    expect(await getOrganizationPlan(seed.orgId)).toBeNull()

    // The stored plan applies when the flag goes on.
    await setOrgFeature(seed.orgId, "billing", "on")
    await inOrg(() => applySourceLimit(seed.orgId))
    expect(Object.values(await statuses(workspaceId)).sort()).toEqual([
      "ok",
      "over_limit",
    ])
    expect(await isIngestionPaused(seed.orgId)).toBe(true)
  })

  it("changes no status with no plan, and reads no plan and no flag with billing off", async () => {
    const workspaceId = await seed.addWorkspace("limit-none")
    const files = [gitFile("e1"), gitFile("e2"), gitFile("e3")]
    const planReads = (statements: string[]) =>
      statements.filter((text) =>
        /organization_plans|org_features|source_limit/.test(text),
      )
    const read = () =>
      listWorkspaceSourceRows({ orgId: seed.orgId, workspaceId })
    const run = (given: typeof files) =>
      statementsOf(async () => {
        await commit(workspaceId, given)
        await inOrg(() => applySourceLimit(seed.orgId))
      })

    expect(planReads(await run(files)).length).toBeGreaterThan(0)
    const rows = await read()
    expect(rows.map((row) => row.status)).toEqual(["ok", "ok", "ok"])
    await inOrg(() => applySourceLimit(seed.orgId))
    expect(await read()).toEqual(rows)

    // A stored limit has no effect while billing is off.
    await setLimit(1)
    vi.stubEnv("BILLING_URL", undefined)
    vi.stubEnv("BILLING_SECRET", undefined)
    const statements = await run([...files, gitFile("e4")])
    expect(await statuses(workspaceId)).toEqual({
      e1: "ok",
      e2: "ok",
      e3: "ok",
      e4: "ok",
    })
    expect(statements.join()).toContain("workspace_sources")
    expect(planReads(statements)).toEqual([])
  })
})
