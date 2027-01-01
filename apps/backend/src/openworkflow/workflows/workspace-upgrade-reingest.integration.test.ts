import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { eq, sql } from "drizzle-orm"
import { initLogger } from "evlog"
import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import { OpenWorkflow } from "openworkflow"
import { BackendPostgres } from "openworkflow/postgres"
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import { withOrgIdContext } from "../../auth/withAuth.js"
import { parseEnv } from "../../config/env.js"
import { getSystemDb, initDb, withOrgDbContext } from "../../db/client.js"
import { members, organizations } from "../../db/schema/auth.js"
import { connections } from "../../db/schema/connections.js"
import { objects } from "../../db/schema/objects.js"
import { repositoryCheckouts } from "../../db/schema/repository_checkouts.js"
import {
  orgFirstWorkspaces,
  workspaces,
  workspaceWriteJobs,
} from "../../db/schema/workspaces.js"
import { readIngestSkillBundle } from "../../domain/ingestion/skill-bundle.js"
import { classifyUpgradeFailure } from "../../domain/upgrades/failure.js"
import {
  UPGRADE_STATUSES,
  upgradeJobId,
} from "../../domain/upgrades/registry.js"
import {
  estimateReingest,
  reingestUpgradeKey,
  workspaceSourceRepositories,
} from "../../domain/upgrades/reingest.js"
import { startWorkspaceUpgrade } from "../../domain/upgrades/start.js"
import { githubSourcePath } from "../../domain/workspace-sources/source-file.js"
import { bootstrapWorkspaceFiles } from "../../domain/workspaces/bootstrap.js"
import { ensureOrgRepositoryForGitUrl } from "../../domain/workspaces/ensure-org-repository.js"
import { resolveWorkspaceReadRevision } from "../../domain/workspaces/resolve-revision.js"
import { workspaceFormatFile } from "../../domain/workspaces/workspace-format.js"
import { codesearchBaseUrl } from "../../lib/agentToolRuntime.js"
import { generateObjectId } from "../../lib/id.js"
import { replaceWorkspaceSourceRows } from "../../models/workspace-sources.js"
import {
  deleteSupersededUpgradeRows,
  failStoppedUpgradeRun,
  getWorkspaceUpgradeRow,
  insertWorkspaceUpgradeRow,
  listWorkspaceUpgradeRows,
  transitionWorkspaceUpgradeRow,
} from "../../models/workspace-upgrades.js"
import { listWorkspaceKnowledgeUnits } from "../../models/workspaces.js"
import { workspaceUpgradeRoutes } from "../../routes/v1/workspace-upgrades-routes.js"
import {
  type GithubTokenLog,
  githubTokenHandlers,
  insertGithubConnection,
  stubGithubApp,
} from "../../test/ingest-github.js"
import { standInIngestShardRuntime } from "../../test/ingest-shard-stand-in.js"
import { workspaceHttpApp } from "../../test/workspace-http-fixture.js"
import { openWorkflowNamespaceId } from "../namespace.js"
import { defineIngestionShardWorkflow } from "./ingestion-shard.js"
import { repositoryIndex } from "./repository-index.js"
import { defineRepositoryIngestionV2Workflow } from "./repository-ingestion-v2.js"
import { defineWorkspaceExtractIngestWorkflow } from "./workspace-extract-ingest.js"
import { workspaceHydrate } from "./workspace-hydrate.js"
import { workspaceOwnershipMigration } from "./workspace-ownership-migration.js"
import { workspaceSemanticMerge } from "./workspace-semantic-merge.js"
import {
  defineWorkspaceUpgradeReingest,
  defineWorkspaceUpgradeReingestRepository,
} from "./workspace-upgrade-reingest.js"
import { defineWorkspaceUpgradeScan } from "./workspace-upgrade-scan.js"

vi.hoisted(() => {
  process.env.OPENWORKFLOW_NAMESPACE_ID = `test-upgrade-reingest-${Math.random().toString(36).slice(2, 10)}`
})

/*
 * The re-ingestion upgrade (CTX-746) end to end, with real Postgres, a real
 * OpenWorkflow worker, the real ingestion v2 workflow, the real broker, and
 * real git. GitHub is a set of local bare repositories
 * (`url.<dir>.insteadOf https://github.com/`); msw mints the GitHub tokens
 * and answers the model calls of the stand-in sandbox. This file has its own
 * OpenWorkflow namespace, so its worker claims no run of another test file.
 */

const MODEL_URL = "https://reingest-model.test/v1/step"
const GIT_ENV = {
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.com",
}

const org = { id: generateObjectId("org"), slug: "" }
org.slug = org.id
const connectionId = generateObjectId("con")
const suffix = Math.random().toString(36).slice(2, 8)
const sourceName = `acme/billing-api-${suffix}`
const otherSource = `acme/ledger-${suffix}`
/** A source repository with no remote: no run can read it. */
const goneSource = `acme/gone-${suffix}`
const contexts = [`acme/context-a-${suffix}`, `acme/context-b-${suffix}`]
const costlySources = [`acme/costly-a-${suffix}`, `acme/costly-b-${suffix}`]
contexts.push(
  `acme/context-c-${suffix}`,
  `acme/context-d-${suffix}`,
  `acme/context-e-${suffix}`,
  `acme/context-f-${suffix}`,
)
contexts.push(`acme/context-g-${suffix}`, `acme/context-h-${suffix}`)
contexts.push(
  `acme/context-i-${suffix}`,
  `acme/context-j-${suffix}`,
  `acme/context-k-${suffix}`,
)
contexts.push(`acme/context-l-${suffix}`, `acme/context-m-${suffix}`)
const [
  ready,
  behind,
  costly,
  wide,
  yamlOnly,
  overlay,
  flaky,
  denied,
  modelDown,
  requeued,
  unqueued,
  cancelQueued,
  cancelRunning,
] = [
  generateObjectId("ws"),
  generateObjectId("ws"),
  generateObjectId("ws"),
  generateObjectId("ws"),
  generateObjectId("ws"),
  generateObjectId("ws"),
  generateObjectId("ws"),
  generateObjectId("ws"),
  generateObjectId("ws"),
  generateObjectId("ws"),
  generateObjectId("ws"),
  generateObjectId("ws"),
  generateObjectId("ws"),
]
// The source repositories of each Workspace. `wide` also links the source
// of `ready`. `yamlOnly` links its repository only in
// `.ctxpipe/sources.yaml`, so ingestion v2 has no destination in it.
// `overlay` has main-era knowledge of its two source repositories.
const sourcesOf = [
  [sourceName],
  [otherSource],
  costlySources,
  [sourceName, otherSource, costlySources[0] ?? ""],
  [otherSource],
  [sourceName, goneSource],
  [otherSource],
  [goneSource],
  [otherSource],
  [otherSource],
  [otherSource],
  [otherSource],
  [otherSource],
]
/** The USD that each model step of a Workspace reports. */
const stepCostUsd = new Map<string, number>()
/** The Workspaces whose model steps report no usage, as a runtime that cannot. */
const noUsage = new Set<string>()
const githubLog: GithubTokenLog = { minted: [], revoked: [] }
const modelCalls: string[] = []

/**
 * The file that a model step writes for a source repository. Each repository
 * has its own path: two repositories that write one path conflict when one
 * publish lands after the pin of the other run, and the conflict calls the
 * merge model, which has no key in this file.
 */
function modelFile(repository: string) {
  const name = (repository.split("/").pop() ?? "")
    .replace(/\.git$/, "")
    .replace(`-${suffix}`, "")
  return {
    path: `knowledge/services/${name}.md`,
    content: `---\nkind: Service\nname: ${name}\n---\n# ${name}\n\nThe ${name} service sends invoices.\n`,
  }
}

const server = setupServer(
  ...githubTokenHandlers(githubLog, () => "fixture-only-github-token"),
  // The write check of a hydrate (after a publish): the app can push.
  http.get("https://api.github.com/repos/:owner/:repo", ({ params }) =>
    HttpResponse.json({
      full_name: `${params.owner}/${params.repo}`,
      default_branch: "main",
      permissions: { push: true },
    }),
  ),
  http.post(MODEL_URL, async ({ request }) => {
    const body = (await request.json()) as {
      workspaceId: string
      args: string[]
    }
    modelCalls.push(body.workspaceId)
    const costUsd = stepCostUsd.get(body.workspaceId)
    return HttpResponse.json({
      more: false,
      ...(noUsage.has(body.workspaceId)
        ? {}
        : {
            usage: {
              inputTokens: 1000,
              outputTokens: 200,
              ...(costUsd ? { costUsd } : {}),
            },
          }),
      files: [
        modelFile(body.args[body.args.indexOf("--source-url") + 1] ?? ""),
      ],
    })
  }),
)

let folder: string
let remotes: string
let backend: BackendPostgres
let worker: ReturnType<OpenWorkflow["newWorker"]>
let runner: OpenWorkflow
let scan: ReturnType<typeof defineWorkspaceUpgradeScan>
let reingest: ReturnType<typeof defineWorkspaceUpgradeReingest>
let repository: ReturnType<typeof defineWorkspaceUpgradeReingestRepository>
/** An org admin of the org of this file, for the HTTP routes. */
let admin: SeededOrg

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV },
  }).trim()
}

function remote(name: string, files: Record<string, string>): string {
  const work = mkdtempSync(join(folder, "work-"))
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true })
    writeFileSync(join(work, path), content)
  }
  git(work, "init", "-q", "-b", "main")
  git(work, "add", "-A")
  git(work, "commit", "-q", "-m", "seed")
  const bare = join(remotes, name)
  mkdirSync(dirname(bare), { recursive: true })
  execFileSync("git", ["clone", "-q", "--bare", work, bare])
  return git(work, "rev-parse", "HEAD")
}

beforeAll(async () => {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl)
    throw new Error("DATABASE_URL is required for the re-ingestion upgrade")
  initDb(databaseUrl)
  admin = await seedOrg()
  stubGithubApp()
  vi.stubEnv("SANDBOX_PROVIDER", "docker")
  server.listen({ onUnhandledFrame: "bypass" })
  folder = mkdtempSync(join(tmpdir(), "upgrade-reingest-"))
  remotes = join(folder, "remotes")
  const gitConfig = join(folder, "gitconfig")
  writeFileSync(
    gitConfig,
    `[url "${remotes}/"]\n\tinsteadOf = https://github.com/\n[protocol "file"]\n\tallow = always\n[uploadpack]\n\tallowAnySHA1InWant = true\n`,
  )
  vi.stubEnv("GIT_CONFIG_GLOBAL", gitConfig)
  remote(sourceName, {
    "package.json": '{ "name": "billing-api" }\n',
    "README.md": "# Billing API\n",
  })
  remote(otherSource, { "README.md": "# Ledger\n" })
  // The first costly source is a small monorepo with three roots.
  remote(costlySources[0] ?? "", {
    "package.json": '{ "name": "cap" }\n',
    // The workspace manifest names the roots, so no model chooses a root.
    "pnpm-workspace.yaml": 'packages:\n  - "."\n  - packages/*\n',
    "packages/a/package.json": '{ "name": "a" }\n',
    "packages/b/package.json": '{ "name": "b" }\n',
  })
  remote(costlySources[1] ?? "", { "package.json": '{ "name": "cap" }\n' })
  // The tree of each Workspace has the format of its row: ingestion v2
  // reads the format at the pinned commit before it publishes (G5).
  // Each source file is in the tree too: the publish checks it.
  const pinned = contexts.map((name, i) => {
    const format = workspaceFormatFile(i === 1 ? 2 : 3)
    return remote(name, {
      "README.md": "# Context\n",
      [format.path]: format.content,
      // A hydrate runs on `overlay`: its bootstrap files are current, so
      // hydrate queues no bootstrap write.
      ...(i === 5
        ? Object.fromEntries(
            bootstrapWorkspaceFiles({
              displayName: "Re-ingest 5",
              existing: new Map(),
            }).map((file) => [file.path, file.content]),
          )
        : {}),
      ...(i === 4
        ? {}
        : Object.fromEntries(
            (sourcesOf[i] ?? []).map((repository) => {
              const [owner = "", repo = ""] = repository.split("/")
              return [
                githubSourcePath(owner, repo),
                `---\nprovider: github\nconnection: ${connectionId}\nrepository: ${repository}\n---\n`,
              ]
            }),
          )),
    })
  })

  // The real stage helpers and script skills, and one fixture model skill.
  const real = await readIngestSkillBundle()
  const bundleDir = join(folder, "bundle")
  for (const file of real.files.filter((f) =>
    ["bin", "discover-roots", "repository"].includes(
      f.path.split("/")[0] ?? "",
    ),
  )) {
    mkdirSync(dirname(join(bundleDir, file.path)), { recursive: true })
    writeFileSync(join(bundleDir, file.path), file.content, {
      mode: file.executable ? 0o755 : 0o644,
    })
  }
  mkdirSync(join(bundleDir, "versions"))
  writeFileSync(join(bundleDir, `versions/${real.version}.md`), "Fixture.\n")
  mkdirSync(join(bundleDir, "classify-kind"))
  writeFileSync(
    join(bundleDir, "classify-kind/SKILL.md"),
    "---\nname: classify-kind\ndescription: Fixture model skill.\n---\n# classify-kind\n",
  )

  await getSystemDb().insert(organizations).values({
    id: org.id,
    slug: org.slug,
    name: "Re-ingestion upgrade proof",
    createdAt: new Date(),
  })
  // The admin check of the routes reads a real session role.
  await getSystemDb()
    .insert(members)
    .values({
      id: `mem_${org.id}`,
      organizationId: org.id,
      userId: admin.userId,
      role: "admin",
      createdAt: new Date(),
    })
  await insertGithubConnection({
    orgId: org.id,
    id: connectionId,
    installationId: 446,
    accountSlug: "acme",
  })
  // `ready`, `costly`, `wide` and `yamlOnly` are at format 3. `wide` has
  // more source repositories than the step budget of this file holds.
  // `behind` is at format 2, so it must merge the format upgrade first (G5).
  for (const [i, workspaceId] of [
    ready,
    behind,
    costly,
    wide,
    yamlOnly,
    overlay,
    flaky,
    denied,
    modelDown,
    requeued,
    unqueued,
    cancelQueued,
    cancelRunning,
  ].entries()) {
    await withOrgDbContext(org.id, (db) =>
      db.insert(workspaces).values({
        id: workspaceId,
        orgId: org.id,
        slug: `reingest-${i}-${suffix}`,
        displayName: `Re-ingest ${i}`,
        workspaceRepositoryUrl: `https://github.com/${contexts[i]}`,
        githubConnectionId: connectionId,
        desiredGeneration: 3,
        desiredSha: pinned[i],
        desiredDefaultBranch: "main",
        writeStatus: "writable",
        formatVersion: i === 1 ? 2 : 3,
      }),
    )
    await replaceWorkspaceSourceRows({
      orgId: org.id,
      workspaceId,
      revision: pinned[i] ?? "",
      // One source file for each repository.
      rows: (sourcesOf[i] ?? []).map((name) => {
        const [owner = "", repo = ""] = name.split("/")
        return {
          // A `.ctxpipe/sources.yaml` entry has its id as the key.
          sourceKey: i === 4 ? "ledger" : githubSourcePath(owner, repo),
          provider: "github",
          connectionId,
          scope: { repositories: [name] },
          status: "ok",
          statusDetail: null,
        }
      }),
    })
  }

  backend = await BackendPostgres.connect(databaseUrl, {
    runMigrations: false,
    namespaceId: openWorkflowNamespaceId(),
  })
  runner = new OpenWorkflow({ backend })
  const deps = {
    runtime: standInIngestShardRuntime({ modelUrl: MODEL_URL, folder }),
    bundle: () => readIngestSkillBundle(bundleDir),
  }
  const shard = defineIngestionShardWorkflow(deps)
  const parent = defineRepositoryIngestionV2Workflow({ ...deps, shard })
  const extract = defineWorkspaceExtractIngestWorkflow()
  scan = defineWorkspaceUpgradeScan([])
  const polls = {
    firstPollSeconds: 1,
    maxTurnPollSeconds: 1,
    maxRunPollSeconds: 1,
  }
  repository = defineWorkspaceUpgradeReingestRepository({ polls })
  // 11 step attempts hold 2 repositories: 5 fixed, 2 for each repository, and
  // one poll of the turn of 2.
  reingest = defineWorkspaceUpgradeReingest({
    polls,
    repository,
    stepBudget: 11,
  })
  runner.implementWorkflow(shard.spec, shard.fn)
  runner.implementWorkflow(parent.spec, parent.fn)
  runner.implementWorkflow(extract.spec, extract.fn)
  runner.implementWorkflow(
    workspaceOwnershipMigration.spec,
    workspaceOwnershipMigration.fn,
  )
  runner.implementWorkflow(
    workspaceSemanticMerge.spec,
    workspaceSemanticMerge.fn,
  )
  runner.implementWorkflow(scan.spec, scan.fn)
  runner.implementWorkflow(repository.spec, repository.fn)
  runner.implementWorkflow(reingest.spec, reingest.fn)
  worker = runner.newWorker({ concurrency: 4 })
  await worker.start()
}, 120_000)

afterAll(async () => {
  await worker?.stop()
  await backend?.stop()
  server.close()
  vi.unstubAllEnvs()
  await withOrgDbContext(org.id, async (db) => {
    await db
      .delete(workspaceWriteJobs)
      .where(eq(workspaceWriteJobs.orgId, org.id))
    await db
      .delete(orgFirstWorkspaces)
      .where(eq(orgFirstWorkspaces.orgId, org.id))
    await db.delete(workspaces).where(eq(workspaces.orgId, org.id))
    await db.delete(connections).where(eq(connections.orgId, org.id))
  })
  await getSystemDb().delete(members).where(eq(members.organizationId, org.id))
  await getSystemDb().delete(organizations).where(eq(organizations.id, org.id))
  // It closes the database pool too.
  await cleanupSeededOrg(admin)
  rmSync(folder, { recursive: true, force: true })
}, 60_000)

let scans = 0
async function runScan() {
  const handle = await runner.runWorkflow(scan.spec, {
    orgId: org.id,
    release: "test",
    trigger: `scan-${++scans}`,
  })
  return handle.result({ timeoutMs: 60_000 })
}

/** The row of the Workspace when its run ended. */
async function settled(workspaceId: string) {
  let current = await row(workspaceId)
  // A read each 100 ms, for at most 6 minutes as before.
  for (
    let i = 0;
    i < 3600 &&
    current?.status !== "completed" &&
    current?.status !== "failed" &&
    current?.status !== "blocked";
    i++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    current = await row(workspaceId)
  }
  return current
}

/** Set the row of the Workspace, as a run or a scan of the past left it. */
async function setRow(
  workspaceId: string,
  fields: Omit<
    Parameters<typeof transitionWorkspaceUpgradeRow>[0],
    "workspaceId" | "key" | "from"
  >,
) {
  await withOrgIdContext(org, async () =>
    transitionWorkspaceUpgradeRow({
      workspaceId,
      key: await key(),
      from: Object.values(UPGRADE_STATUSES),
      ...fields,
    }),
  )
}

/** An upgrade run of the Workspace that ended before it did its work. */
async function endedUpgradeRun(workspaceId: string, approvedAt?: string) {
  const handle = await runner.runWorkflow(
    reingest.spec,
    { orgId: org.id, workspaceId, key: await key() },
    {
      availableAt: new Date(Date.now() + 3_600_000),
      ...(approvedAt
        ? {
            idempotencyKey: `${upgradeJobId(workspaceId, await key())}:${approvedAt}`,
          }
        : {}),
    },
  )
  await runner.cancelWorkflowRun(handle.workflowRun.id)
  return handle.workflowRun.id
}

async function setWorkspace(
  workspaceId: string,
  fields: { formatVersion: number | null; desiredSha?: string | null },
) {
  await withOrgDbContext(org.id, (db) =>
    db.update(workspaces).set(fields).where(eq(workspaces.id, workspaceId)),
  )
}

const key = async () =>
  reingestUpgradeKey((await readIngestSkillBundle()).version)
const row = async (workspaceId: string) =>
  withOrgIdContext(org, async () =>
    getWorkspaceUpgradeRow(workspaceId, await key()),
  )
const start = async (workspaceId: string) =>
  withOrgIdContext(org, async () =>
    startWorkspaceUpgrade({
      orgId: org.id,
      workspaceId,
      key: await key(),
      userId: "user_admin",
    }),
  )

/**
 * The repository runs of the last upgrade run of the Workspace, in the order
 * that they started.
 */
async function repositoryRunsOf(workspaceId: string) {
  const upgradeRunId = (await row(workspaceId))?.workflowRunId ?? ""
  const result = await getSystemDb().execute<{
    created_at: string | Date
    finished_at: string | Date
  }>(sql`
    select created_at, finished_at from openworkflow.workflow_runs
    where namespace_id = ${openWorkflowNamespaceId()}
      and workflow_name = 'workspace-upgrade-reingest-repository'
      and input->>'upgradeRunId' = ${upgradeRunId}
    order by created_at, id
  `)
  return result.rows.map((r) => ({
    createdAt: new Date(r.created_at).getTime(),
    finishedAt: new Date(r.finished_at).getTime(),
  }))
}

/** The `record-wait` steps of the last upgrade run of the Workspace. */
async function waitsOf(workspaceId: string) {
  const upgradeRunId = (await row(workspaceId))?.workflowRunId ?? ""
  const result = await getSystemDb().execute<{ step_name: string }>(sql`
    select step_name from openworkflow.step_attempts
    where namespace_id = ${openWorkflowNamespaceId()}
      and workflow_run_id = ${upgradeRunId}
      and step_name = 'record-wait'
  `)
  return result.rows.map((r) => r.step_name)
}

/** The ingestion v2 runs that a re-ingestion started in this file (of one Workspace). */
async function reingestRuns(workspaceId = "") {
  const result = await getSystemDb().execute<{ id: string }>(sql`
    select id from openworkflow.workflow_runs
    where namespace_id = ${openWorkflowNamespaceId()}
      and workflow_name = 'repository-ingestion-v2'
      and idempotency_key like ${`upgrade-reingest:${org.id}:${workspaceId}%`}
  `)
  return result.rows.map((r) => r.id)
}

it(
  "offers the re-ingestion with an estimate, blocks it below format 3, and runs ingestion v2 once per click",
  { timeout: 420_000 },
  async () => {
    // No ingest sandbox runtime.
    vi.stubEnv("SANDBOX_PROVIDER", "nitro")
    vi.stubEnv("AGENT_SANDBOX_CLUSTER", "")
    await runScan()
    expect(await row(ready)).toMatchObject({
      status: "blocked",
      upgrade: { blockedReason: "sandbox_unavailable" },
    })
    vi.stubEnv("SANDBOX_PROVIDER", "docker")

    expect(await runScan()).toMatchObject({
      reingest: expect.arrayContaining([
        expect.objectContaining({
          workspaceId: ready,
          status: "awaiting_operator",
        }),
        expect.objectContaining({ workspaceId: behind, status: "blocked" }),
      ]),
    })
    const waiting = await row(ready)
    expect(waiting).toMatchObject({
      status: "awaiting_operator",
      upgrade: {
        targetFormat: 3,
        estimate: {
          repositories: 1,
          perRepository: [
            expect.objectContaining({
              repository: sourceName,
              basis: "heuristic",
            }),
          ],
        },
      },
    })
    const estimate = waiting?.upgrade.estimate
    expect(estimate?.costUsd.high).toBeGreaterThan(estimate?.costUsd.low ?? 0)
    expect(estimate?.minutes.high).toBeGreaterThan(estimate?.minutes.low ?? 0)
    expect(await row(behind)).toMatchObject({
      status: "blocked",
      upgrade: { blockedReason: "needs_format" },
    })
    // The scan starts nothing.
    expect(await reingestRuns()).toEqual([])
    expect(modelCalls).toEqual([])

    expect(await start(behind)).toMatchObject({ kind: "blocked" })
    // The runtime of this Workspace cannot report the model usage.
    noUsage.add(ready)
    expect(await start(ready)).toMatchObject({ kind: "queued" })
    expect(await start(ready)).toMatchObject({ kind: "existing" })

    const done = await settled(ready)
    expect(done).toMatchObject({
      status: "completed",
      upgrade: {
        approvedBy: "user_admin",
        repositories: [
          expect.objectContaining({
            repository: sourceName,
            status: "done",
            // The spend is unknown, not 0 with no note.
            spendUnknown: true,
            report: expect.arrayContaining([
              expect.stringContaining("Spend unknown"),
            ]),
          }),
        ],
      },
    })
    // One click, one ingestion v2 run, and its publish is on the default
    // branch of the Workspace.
    const runs = await reingestRuns()
    expect(runs).toHaveLength(1)
    expect(done?.upgrade.repositories?.[0]?.runId).toBe(runs[0])
    expect(modelCalls).toContain(ready)
    // `wide` also links the repository, but its operator approved nothing:
    // the run has no model step for it and no publish to it.
    expect(modelCalls).not.toContain(wide)
    expect(
      git(
        join(remotes, contexts[3] ?? ""),
        "ls-tree",
        "-r",
        "--name-only",
        "main",
      ),
    ).not.toContain("knowledge/services/billing-api.md")
    expect(
      git(
        join(remotes, contexts[0] ?? ""),
        "show",
        "main:knowledge/services/billing-api.md",
      ),
    ).toContain("The billing-api service sends invoices.")

    // A click after the run starts nothing.
    expect(await start(ready)).toMatchObject({ kind: "completed" })
    await runScan()
    expect(await row(ready)).toMatchObject({ status: "completed" })
    expect(await reingestRuns()).toHaveLength(1)

    // The next estimate reads the finished run, also when its discovery
    // waited for a sandbox.
    await getSystemDb().execute(sql`
      update openworkflow.step_attempts
      set step_name = 'discover-roots:wait-1'
      where namespace_id = ${openWorkflowNamespaceId()}
        and step_name = 'discover-roots'
    `)
    const repositories = await workspaceSourceRepositories(org.id, ready)
    const next = await estimateReingest({
      orgId: org.id,
      repositories,
      bundleSkills: (await readIngestSkillBundle()).skills,
    })
    expect(next.perRepository).toEqual([
      expect.objectContaining({
        repository: sourceName,
        basis: "history",
        roots: { low: 1, high: 1 },
      }),
    ])
  },
)

it(
  "skips a repository that an earlier run did at the same commit, so a new start does not pay for it again",
  { timeout: 120_000 },
  async () => {
    const before = await row(ready)
    expect(before?.upgrade.repositories?.[0]).toMatchObject({ status: "done" })
    await setRow(ready, {
      to: "failed",
      failureReason: "An earlier run failed.",
    })
    expect(await start(ready)).toMatchObject({ kind: "queued" })
    expect(await settled(ready)).toMatchObject({
      status: "completed",
      upgrade: {
        repositories: [
          expect.objectContaining({
            repository: sourceName,
            status: "done",
            runId: before?.upgrade.repositories?.[0]?.runId,
            report: ["An earlier run did this commit."],
          }),
        ],
      },
    })
    expect(await reingestRuns(ready)).toHaveLength(1)
  },
)

it(
  "fails the re-ingestion when the ingestion run has no destination in the Workspace",
  { timeout: 420_000 },
  async () => {
    expect(await row(yamlOnly)).toMatchObject({ status: "awaiting_operator" })
    expect(await start(yamlOnly)).toMatchObject({ kind: "queued" })
    const failed = await settled(yamlOnly)
    expect(failed).toMatchObject({
      status: "failed",
      failureReason: expect.stringContaining(otherSource),
      upgrade: {
        repositories: [
          expect.objectContaining({
            repository: otherSource,
            status: "failed",
            report: expect.arrayContaining([
              expect.stringContaining("was not a destination"),
            ]),
          }),
        ],
      },
    })
    // A Workspace that is not a destination stays so: no automatic retry.
    expect(failed?.upgrade.autoRetry).toBeUndefined()
    expect(
      classifyUpgradeFailure({
        status: failed?.status ?? "",
        failureReason: failed?.failureReason ?? null,
        repositories: failed?.upgrade.repositories,
      }),
    ).toMatchObject({ code: "unknown", repository: otherSource })
    expect(await reingestRuns(yamlOnly)).toHaveLength(1)
    expect(modelCalls).not.toContain(yamlOnly)
  },
)

it(
  "runs every model step when the spend is high, publishes all of it, and records the spend; its repositories and another re-ingestion of the org run at the same time",
  { timeout: 420_000 },
  async () => {
    // Each model step reports $50. The first repository has three roots
    // and the second one root, so the run spends $200. The product records
    // spend and does not cap it (ADR-052): each step runs.
    stepCostUsd.set(costly, 50)
    expect(await row(costly)).toMatchObject({ status: "awaiting_operator" })
    const callsBefore = modelCalls.filter((id) => id === costly).length
    expect(await start(costly)).toMatchObject({ kind: "queued" })
    // A second re-ingestion of the org, at the same time (ADR-052, revision
    // 2026-11-25). It fails again: its Workspace is not a destination.
    expect(await start(yamlOnly)).toMatchObject({ kind: "queued" })
    const finished = await settled(costly)
    expect(await settled(yamlOnly)).toMatchObject({ status: "failed" })
    // No re-ingestion waited for another one. The two repository runs of
    // `costly` ran at the same time, and the repository run of `yamlOnly`
    // started before the run of `costly` ended. One after the other, a
    // repository run started only after the run before it ended.
    const [runA, runB] = await repositoryRunsOf(costly)
    const [otherRun] = await repositoryRunsOf(yamlOnly)
    if (!runA || !runB || !otherRun)
      throw new Error("A repository run is missing")
    expect(runB.createdAt).toBeLessThan(runA.finishedAt)
    expect(runA.createdAt).toBeLessThan(runB.finishedAt)
    expect(otherRun.createdAt).toBeLessThan(
      Math.max(runA.finishedAt, runB.finishedAt),
    )
    for (const workspaceId of [costly, yamlOnly])
      expect(await waitsOf(workspaceId)).toEqual([])
    expect(finished).toMatchObject({
      status: "completed",
      upgrade: {
        repositories: [
          expect.objectContaining({
            repository: costlySources[0],
            status: "done",
            spendUsd: 150,
          }),
          expect.objectContaining({
            repository: costlySources[1],
            status: "done",
            spendUsd: 50,
          }),
        ],
      },
    })
    expect(modelCalls.filter((id) => id === costly).length - callsBefore).toBe(
      4,
    )
    expect(
      git(
        join(remotes, contexts[2] ?? ""),
        "show",
        `main:${modelFile(costlySources[0] ?? "").path}`,
      ),
    ).toContain("The costly-a service sends invoices.")
    stepCostUsd.delete(costly)
    const [first, second] = finished?.upgrade.repositories ?? []

    // The later tests of this file start from a failed row whose second
    // repository did not run.
    await setRow(costly, {
      to: "failed",
      failureReason: "The re-ingestion stopped.",
      upgrade: {
        repositories: [
          first as NonNullable<typeof first>,
          {
            ...(second as NonNullable<typeof second>),
            status: "failed",
            report: ["Not started."],
          },
        ],
      },
    })
  },
)

it(
  "refuses to start above the repositories that the step budget holds, with a clear reason",
  { timeout: 120_000 },
  async () => {
    expect(await row(wide)).toMatchObject({ status: "awaiting_operator" })
    const callsBefore = modelCalls.length
    expect(await start(wide)).toMatchObject({ kind: "queued" })
    expect(await settled(wide)).toMatchObject({
      status: "failed",
      failureReason: expect.stringMatching(
        /3 source repositories.*at most 2.*Remove some source repositories/,
      ),
    })
    // Nothing ran: no ingestion run and no model call.
    expect(await reingestRuns(wide)).toEqual([])
    expect(modelCalls).toHaveLength(callsBefore)
  },
)

it("keeps the row when the scan cannot read the format, or the format is newer than this code", async () => {
  expect(await row(costly)).toMatchObject({ status: "failed" })
  const [workspace] = await withOrgDbContext(org.id, (db) =>
    db.select().from(workspaces).where(eq(workspaces.id, costly)),
  )
  // No cached format and no commit: git cannot give the format file now.
  // Then a format that is newer than this code.
  for (const fields of [
    { formatVersion: null, desiredSha: null },
    { formatVersion: 4 },
  ]) {
    await setWorkspace(costly, fields)
    await runScan()
    expect(await row(costly)).toMatchObject({ status: "failed" })
    expect((await row(costly))?.upgrade.blockedReason).toBeUndefined()
  }
  await setWorkspace(costly, {
    formatVersion: 3,
    desiredSha: workspace?.desiredSha ?? null,
  })
})

it(
  "fails a re-ingestion row whose run ended in queued or in running, and a new start then works",
  { timeout: 420_000 },
  async () => {
    // Queued: the run of this click ended before it claimed the row.
    const approvedAt = new Date().toISOString()
    await endedUpgradeRun(costly, approvedAt)
    await setRow(costly, {
      to: "queued",
      upgrade: { approvedAt },
      workflowRunId: null,
    })
    await withOrgIdContext(org, () => failStoppedUpgradeRun(costly))
    expect(await row(costly)).toMatchObject({
      status: "failed",
      failureReason: "The upgrade run stopped before it finished.",
    })

    // Running: the recorded run ended without its result.
    await setRow(costly, {
      to: "running",
      workflowRunId: await endedUpgradeRun(costly),
    })
    await runScan()
    expect(await row(costly)).toMatchObject({
      status: "failed",
      failureReason: "The upgrade run stopped before it finished.",
    })

    stepCostUsd.delete(costly)
    // An earlier run did the first repository and spent a lot. The new
    // run skips it and keeps that spend in the report.
    const [first, ...rest] = (await row(costly))?.upgrade.repositories ?? []
    expect(first?.sha).toEqual(expect.any(String))
    await setRow(costly, {
      to: "failed",
      upgrade: {
        repositories: [
          {
            ...(first as NonNullable<typeof first>),
            status: "done",
            spendUsd: 1_000,
          },
          // An earlier run of the second repository reported its spend as
          // incomplete: a retry does not show a complete-looking spend.
          ...rest.map((r, index) =>
            index === 0 ? { ...r, spendUsd: 5, spendUnknown: true } : r,
          ),
        ],
      },
    })
    // A publish of the first repository can land after the pin of the new
    // run: the time limit can cancel that run after its push. Force that
    // order: the new run publishes on a default branch that moved.
    const work = mkdtempSync(join(folder, "late-"))
    git(work, "clone", "-q", join(remotes, contexts[2] ?? ""), ".")
    const late = modelFile(costlySources[0] ?? "")
    mkdirSync(dirname(join(work, late.path)), { recursive: true })
    writeFileSync(join(work, late.path), late.content)
    git(work, "add", "-A")
    git(work, "commit", "-q", "-m", "A late publish of the first repository")
    git(work, "push", "-q", "origin", "HEAD:main")
    expect(await start(costly)).toMatchObject({ kind: "queued" })
    expect(await settled(costly)).toMatchObject({
      status: "completed",
      upgrade: {
        repositories: [
          expect.objectContaining({ status: "done", spendUsd: 1_000 }),
          expect.objectContaining({ status: "done", spendUnknown: true }),
        ],
      },
    })
  },
)

it("deletes only the superseded rows of the same family", async () => {
  const insert = (key: string) =>
    insertWorkspaceUpgradeRow({
      workspaceId: behind,
      generation: 3,
      status: "awaiting_operator",
      upgrade: { key, fromFormat: 2, targetFormat: 3 },
    })
  const keys = async () =>
    (await listWorkspaceUpgradeRows(behind)).map((r) => r.upgrade.key).sort()
  await withOrgIdContext(org, async () => {
    const current = await key()
    await insert("format-3")
    await insert("reingest-ingest-older")
    // A re-ingestion scan keeps the format rows.
    await deleteSupersededUpgradeRows({
      workspaceId: behind,
      key: current,
      statuses: ["awaiting_operator", "blocked", "failed"],
    })
    expect(await keys()).toEqual(["format-3", current].sort())
    // A format scan keeps the re-ingestion rows.
    await deleteSupersededUpgradeRows({
      workspaceId: behind,
      key: "format-4",
      statuses: ["awaiting_operator", "blocked", "failed"],
    })
    expect(await keys()).toEqual([current])
  })
})

/*
 * Main-era knowledge stays in the projection until the re-ingestion did its
 * repository. This test runs the real hydrate, so it comes last: a hydrate
 * replaces the source rows of a Workspace from its tree.
 */
it(
  "drops the main-era knowledge of each repository that the re-ingestion did, and keeps the others",
  { timeout: 420_000 },
  async () => {
    // A gateway in front of OpenRouter: the route of hosted.
    vi.stubEnv("MODEL_PROVIDER", "openrouter")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-only")
    vi.stubEnv("MODEL_PROVIDER_URL", "https://reingest-embeddings.test/v1")
    server.use(
      // Hydrate checks that ctxpipe can write to the Workspace repository.
      http.get(`https://api.github.com/repos/${contexts[5]}`, () =>
        HttpResponse.json({
          id: 7_000,
          full_name: contexts[5],
          default_branch: "main",
          permissions: { push: true },
        }),
      ),
      http.post(
        "https://reingest-embeddings.test/v1/embeddings",
        async ({ request }) => {
          const body = (await request.json()) as { input: string[] }
          return HttpResponse.json({
            data: body.input.map((_, index) => ({
              index,
              embedding: Array(2000).fill(0.01),
            })),
          })
        },
      ),
    )
    // The worker gets the hydrate workflow.
    await worker.stop()
    runner.implementWorkflow(workspaceHydrate.spec, workspaceHydrate.fn)
    // The source repository now has an org repository row, so ingestion v2
    // indexes it first. Codesearch is not in this test: the index is a
    // stand-in that does nothing.
    runner.implementWorkflow(
      repositoryIndex.spec,
      (async () => null) as unknown as typeof repositoryIndex.fn,
    )
    worker = runner.newWorker({ concurrency: 4 })
    await worker.start()

    // A main-era org: `overlay` is its first Workspace, and each source
    // repository has an object in Postgres.
    await withOrgIdContext(org, async () => {
      for (const [repository, name] of [
        // Not the path of the file that the re-ingestion writes, so that
        // only the done mark can drop it.
        [sourceName, "Billing worker"],
        [goneSource, "Gone service"],
      ] as const) {
        const row = await ensureOrgRepositoryForGitUrl({
          orgId: org.id,
          gitUrl: `https://github.com/${repository}.git`,
        })
        if (!row) throw new Error("No org repository was created")
        if (repository === sourceName)
          await withOrgDbContext(org.id, (db) =>
            db
              .insert(orgFirstWorkspaces)
              .values({
                orgId: org.id,
                workspaceId: overlay,
                sourceRepositoryId: row.id,
              })
              // An earlier test of this file set the first Workspace.
              .onConflictDoUpdate({
                target: orgFirstWorkspaces.orgId,
                set: { workspaceId: overlay, sourceRepositoryId: row.id },
              }),
          )
        await withOrgDbContext(org.id, (db) =>
          db.insert(objects).values({
            id: generateObjectId("obj"),
            orgId: org.id,
            kind: "Service",
            deduplicationKey: `svc:${row.id}:${name}`,
            payload: { name, summary: `The ${name}.` },
          }),
        )
      }
    })
    // An old checkout of the source repository: the v2 run collects it
    // after its index step (CTX-973).
    const oldCheckout = `rev:${"d".repeat(40)}`
    const collected: string[][] = []
    await withOrgIdContext(org, async () => {
      const row = await ensureOrgRepositoryForGitUrl({
        orgId: org.id,
        gitUrl: `https://github.com/${sourceName}.git`,
      })
      if (!row) throw new Error("No org repository was created")
      const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000)
      await withOrgDbContext(org.id, (db) =>
        db.insert(repositoryCheckouts).values({
          id: generateObjectId("co"),
          orgId: org.id,
          repositoryId: row.id,
          checkoutKey: oldCheckout,
          createdAt: twoHoursAgo,
          updatedAt: twoHoursAgo,
        }),
      )
      server.use(
        http.post(
          `${codesearchBaseUrl()}/${row.id}/checkouts/delete`,
          async ({ request }) => {
            const { checkoutKeys } = (await request.json()) as {
              checkoutKeys: string[]
            }
            collected.push(checkoutKeys)
            return HttpResponse.json({
              deleted: checkoutKeys.map((checkoutKey) => ({ checkoutKey })),
              skipped: [],
            })
          },
        ),
      )
    })
    const legacyPaths = () =>
      withOrgIdContext(org, async () =>
        (await listWorkspaceKnowledgeUnits(overlay)).units
          .filter((unit) => unit.source === "legacy")
          .map((unit) => unit.path)
          .sort(),
      )
    try {
      const revision = await withOrgIdContext(org, () =>
        resolveWorkspaceReadRevision({
          orgId: org.id,
          workspaceId: overlay,
          env: parseEnv(process.env),
        }),
      )
      if (!revision) throw new Error("The overlay Workspace has no revision")
      const first = await runner.runWorkflow(workspaceHydrate.spec, {
        orgId: org.id,
        workspaceId: overlay,
        revision: revision.revision,
      })
      expect(await first.result({ timeoutMs: 120_000 })).toMatchObject({
        hydrated: true,
      })
      expect(await legacyPaths()).toEqual([
        "knowledge/services/billing-worker.md",
        "knowledge/services/gone-service.md",
      ])

      // The run does the readable repository; it cannot read the other.
      await runScan()
      expect(await start(overlay)).toMatchObject({ kind: "queued" })
      expect(await settled(overlay)).toMatchObject({
        status: "failed",
        upgrade: {
          repositories: [
            expect.objectContaining({ repository: sourceName, status: "done" }),
            expect.objectContaining({
              repository: goneSource,
              status: "failed",
            }),
          ],
        },
      })
      // The v2 run of the source repository deleted its old checkout.
      expect(collected).toEqual([[oldCheckout]])
      expect(
        await withOrgDbContext(org.id, (db) =>
          db
            .select({ key: repositoryCheckouts.checkoutKey })
            .from(repositoryCheckouts)
            .where(eq(repositoryCheckouts.checkoutKey, oldCheckout)),
        ),
      ).toEqual([])
      // The run queued a hydrate that drops the overlay of the done
      // repository. The overlay of the other repository stays.
      await expect
        .poll(legacyPaths, { timeout: 120_000, interval: 1_000 })
        .toEqual(["knowledge/services/gone-service.md"])
      // Only the step in which the repository became done queued it. The
      // later record steps changed no done mark.
      const reprojects = (
        await backend.listWorkflowRuns({ limit: 1_000 })
      ).data.filter((workflowRun) => {
        const queued = workflowRun.input as {
          workspaceId?: string
          reproject?: boolean
        } | null
        return (
          workflowRun.workflowName === "workspace-hydrate" &&
          queued?.workspaceId === overlay &&
          queued.reproject === true
        )
      })
      expect(reprojects).toHaveLength(1)
    } finally {
      await withOrgDbContext(org.id, (db) =>
        db.delete(objects).where(eq(objects.orgId, org.id)),
      )
    }
  },
)

it(
  "retries once by itself when a run fails for a temporary cause, and completes",
  { timeout: 420_000 },
  async () => {
    // Another publish of the same file lands on the default branch of the
    // Workspace after the run pinned it and before the run publishes. The
    // merge needs a model, which this file does not give, so the run fails
    // with a publish conflict, a temporary cause. The retry pins the new
    // default branch, so it has nothing to merge.
    let landed = false
    server.use(
      http.post(MODEL_URL, async ({ request }) => {
        const body = (await request.clone().json()) as { workspaceId: string }
        if (body.workspaceId !== flaky || landed) return undefined
        landed = true
        const work = mkdtempSync(join(folder, "other-publish-"))
        git(work, "clone", "-q", join(remotes, contexts[6] ?? ""), ".")
        const other = modelFile(otherSource)
        mkdirSync(dirname(join(work, other.path)), { recursive: true })
        writeFileSync(
          join(work, other.path),
          "---\nkind: Service\nname: ledger\n---\n# ledger\n\nAn older text.\n",
        )
        git(work, "add", "-A")
        git(work, "commit", "-q", "-m", "Another publish of the same file")
        git(work, "push", "-q", "origin", "HEAD:main")
        return undefined
      }),
    )
    expect(await row(flaky)).toMatchObject({ status: "awaiting_operator" })
    expect(await start(flaky)).toMatchObject({ kind: "queued" })
    const done = await settled(flaky)
    expect(done).toMatchObject({
      status: "completed",
      upgrade: {
        approvedBy: "user_admin",
        autoRetry: { failedRunId: expect.any(String) },
        repositories: [
          expect.objectContaining({ repository: otherSource, status: "done" }),
        ],
      },
    })
    // The failed run and the retry each started one ingestion run, and the
    // retry is a different upgrade run.
    expect(await reingestRuns(flaky)).toHaveLength(2)
    expect(done?.upgrade.autoRetry?.failedRunId).not.toBe(done?.workflowRunId)
  },
)

it(
  "fails at once, with no retry, when the cause is not temporary, and a start by the user clears the record",
  { timeout: 420_000 },
  async () => {
    // The source repository has no remote: ctxpipe cannot read it, which a
    // second run cannot change.
    // setup-evlog turns evlog off; this test reads the line of the failure.
    const events: string[] = []
    initLogger({
      env: { service: "ctxpipe-backend", environment: "test" },
      pretty: false,
      drain: (ctx) => {
        events.push(JSON.stringify(ctx.event))
      },
    })
    onTestFinished(() => initLogger({ enabled: false }))
    expect(await row(denied)).toMatchObject({ status: "awaiting_operator" })
    expect(await start(denied)).toMatchObject({ kind: "queued" })
    const failed = await settled(denied)
    // The line has the kind of the error, and no URL and no output of git.
    await expect
      .poll(() => events.find((event) => event.includes("tip-failed")))
      .toBeDefined()
    expect(events.find((event) => event.includes("tip-failed"))).not.toMatch(
      /acme\/gone-|ls-remote/,
    )
    expect(failed).toMatchObject({
      status: "failed",
      upgrade: {
        repositories: [
          expect.objectContaining({
            repository: goneSource,
            status: "failed",
            // A text of ctxpipe, and not the error of git.
            report: [
              "ctxpipe cannot read the default branch of the repository. ctxpipe does not know the cause. The log of ctxpipe has more about it.",
            ],
          }),
        ],
      },
    })
    expect(failed?.upgrade.autoRetry).toBeUndefined()
    expect(
      classifyUpgradeFailure({
        status: failed?.status ?? "",
        failureReason: failed?.failureReason ?? null,
        repositories: failed?.upgrade.repositories,
      }),
    ).toMatchObject({ code: "source_access", repository: goneSource })
    expect(await reingestRuns(denied)).toEqual([])

    // A start by the user removes the record of an earlier automatic retry.
    await setRow(denied, {
      to: "failed",
      failureReason: "The re-ingestion did not finish.",
      upgrade: {
        autoRetry: { failedRunId: "run_earlier" },
      },
    })
    expect(await row(denied)).toMatchObject({
      upgrade: { autoRetry: { failedRunId: "run_earlier" } },
    })
    const queued = await start(denied)
    expect(queued).toMatchObject({ kind: "queued" })
    expect(
      (await row(denied))?.upgrade.autoRetry,
      "the start by the user removes the record",
    ).toBeUndefined()
    expect(await settled(denied)).toMatchObject({ status: "failed" })
  },
)

/**
 * A model provider that is down for each model call of the Workspace while
 * the first upgrade run owns the row. `onFirstCall` runs once, at the first
 * call, with that run.
 */
function modelDownForFirstRun(
  workspaceId: string,
  onFirstCall?: (upgradeRunId: string) => Promise<void>,
) {
  let firstRun: string | null = null
  server.use(
    http.post(MODEL_URL, async ({ request }) => {
      const body = (await request.clone().json()) as { workspaceId: string }
      if (body.workspaceId !== workspaceId) return undefined
      const owner = (await row(workspaceId))?.workflowRunId ?? ""
      if (firstRun === null) {
        firstRun = owner
        await onFirstCall?.(owner)
      }
      if (owner !== firstRun) return undefined
      return HttpResponse.json({ error: "overloaded" }, { status: 503 })
    }),
  )
}

/** The step failures of each ingestion v2 run of the Workspace, oldest first. */
async function stepFailuresOfRuns(workspaceId: string) {
  const result = await getSystemDb().execute<{
    output: { workspaces?: Array<{ stepFailures?: object }> } | null
  }>(sql`
    select output from openworkflow.workflow_runs
    where namespace_id = ${openWorkflowNamespaceId()}
      and workflow_name = 'repository-ingestion-v2'
      and idempotency_key like ${`upgrade-reingest:${org.id}:${workspaceId}%`}
    order by created_at
  `)
  return result.rows.map((r) => r.output?.workspaces?.[0]?.stepFailures)
}

it(
  "starts the run again by itself, once, when a model step fails after its attempts, and completes",
  { timeout: 420_000 },
  async () => {
    // The model provider is down for the first run only, as an outage that
    // ends.
    modelDownForFirstRun(modelDown)
    expect(await row(modelDown)).toMatchObject({ status: "awaiting_operator" })
    expect(await start(modelDown)).toMatchObject({ kind: "queued" })
    const done = await settled(modelDown)
    expect(done).toMatchObject({
      status: "completed",
      upgrade: {
        autoRetry: { failedRunId: expect.any(String) },
        repositories: [
          expect.objectContaining({ repository: otherSource, status: "done" }),
        ],
      },
    })
    expect(done?.upgrade.autoRetry?.failedRunId).not.toBe(done?.workflowRunId)
    // The first ingestion run counted the failed model step. The retry had
    // no failed step.
    expect(await stepFailuresOfRuns(modelDown)).toEqual([
      { model: expect.any(Number) },
      undefined,
    ])
  },
)

it(
  "queues the retry run when an earlier attempt of the failure step queued the row but not the run",
  { timeout: 420_000 },
  async () => {
    // At the first model call, the row is as an attempt of the failure step
    // left it when it stopped before the enqueue: queued again after this
    // run, with the approval of the retry, and no retry run.
    const approvedAt = "2026-01-02T03:04:05.000Z"
    modelDownForFirstRun(requeued, (upgradeRunId) =>
      setRow(requeued, {
        to: "queued",
        upgrade: { approvedAt, autoRetry: { failedRunId: upgradeRunId } },
      }),
    )
    expect(await row(requeued)).toMatchObject({ status: "awaiting_operator" })
    expect(await start(requeued)).toMatchObject({ kind: "queued" })
    // A failure step that did not take the re-entry path leaves the row
    // `queued` with no run, so it does not complete.
    const done = await settled(requeued)
    expect(done).toMatchObject({
      status: "completed",
      upgrade: { approvedAt, autoRetry: { failedRunId: expect.any(String) } },
    })
    expect(done?.upgrade.autoRetry?.failedRunId).not.toBe(done?.workflowRunId)
    expect(await reingestRuns(requeued)).toHaveLength(2)
  },
)

it(
  "fails the row, and keeps no queued row, when ctxpipe cannot queue the retry",
  { timeout: 420_000 },
  async () => {
    server.use(
      http.post(MODEL_URL, async ({ request }) => {
        const body = (await request.clone().json()) as { workspaceId: string }
        if (body.workspaceId !== unqueued) return undefined
        return HttpResponse.json({ error: "overloaded" }, { status: 503 })
      }),
    )
    // Postgres refuses the second upgrade run of the Workspace: the retry.
    // A sequence is not transactional, so the count stays.
    const { Pool } = await import("pg")
    const { ownerUrlForMigrate } = await import("../../db/owner-migrate-url.js")
    const owner = new Pool({
      connectionString: ownerUrlForMigrate(process.env.DATABASE_URL ?? ""),
    })
    const fault = `ctx896_fault_${suffix}`
    await owner.query(`
      create sequence public.${fault}_seq;
      create function public.${fault}() returns trigger
      language plpgsql as $$
      begin
        if new.workflow_name = 'workspace-upgrade-reingest'
          and new.input->>'workspaceId' = '${unqueued}'
          and nextval('public.${fault}_seq') = 2 then
          raise exception 'The workflow queue is unavailable';
        end if;
        return new;
      end $$;
      create trigger ${fault} before insert on openworkflow.workflow_runs
        for each row execute function public.${fault}();
    `)
    let failed: Awaited<ReturnType<typeof row>> | undefined
    try {
      expect(await row(unqueued)).toMatchObject({
        status: "awaiting_operator",
      })
      expect(await start(unqueued)).toMatchObject({ kind: "queued" })
      failed = await settled(unqueued)
    } finally {
      await owner.query(`
        drop trigger ${fault} on openworkflow.workflow_runs;
        drop function public.${fault}();
        drop sequence public.${fault}_seq;
      `)
      await owner.end()
    }
    expect(failed).toMatchObject({
      status: "failed",
      failureReason: expect.stringContaining(otherSource),
      upgrade: {
        repositories: [
          expect.objectContaining({
            repository: otherSource,
            status: "partial",
            report: expect.arrayContaining([
              expect.stringMatching(
                /^\d+ ingest steps? failed after 3 attempts\. The model returned an error\.$/,
              ),
            ]),
          }),
        ],
      },
    })
    // The retry did not start, so the card does not say that it did.
    expect(failed?.upgrade.autoRetry).toBeUndefined()
    expect(
      classifyUpgradeFailure({
        status: failed?.status ?? "",
        failureReason: failed?.failureReason ?? null,
        repositories: failed?.upgrade.repositories,
      }),
    ).toMatchObject({ code: "model", repository: otherSource })
    expect(await reingestRuns(unqueued)).toHaveLength(1)
  },
)

/** The cancel route, as the org admin of this file clicks it. */
async function cancel(workspaceId: string) {
  const slug = (
    await withOrgDbContext(org.id, (db) =>
      db
        .select({ slug: workspaces.slug })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId)),
    )
  )[0]?.slug
  const response = await workspaceHttpApp(
    { ...org, name: "Re-ingestion upgrade proof" },
    workspaceUpgradeRoutes,
  ).request(`/workspaces/${slug}/upgrades/${await key()}/cancel`, {
    method: "POST",
    headers: { cookie: admin.cookie },
  })
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  }
}

/**
 * Each workflow run of the re-ingestion of the Workspace: the upgrade runs,
 * their repository runs, the ingestion runs and each child run of those,
 * with the time of their last step attempt.
 */
async function runTree(workspaceId: string) {
  const result = await getSystemDb().execute<{
    id: string
    workflow_name: string
    status: string
    /** The driver gives a time as text. */
    last_step_at: string | null
  }>(sql`
    with recursive tree(id) as (
      select id from openworkflow.workflow_runs
      where namespace_id = ${openWorkflowNamespaceId()}
        and (starts_with(idempotency_key, ${`${upgradeJobId(workspaceId, await key())}:`})
          or starts_with(idempotency_key, ${`upgrade-reingest:${org.id}:${workspaceId}:`})
          or (workflow_name = 'workspace-upgrade-reingest-repository'
            and input->>'workspaceId' = ${workspaceId}))
      union
      select child.id from openworkflow.workflow_runs child
      join openworkflow.step_attempts parent_step
        on parent_step.namespace_id = child.parent_step_attempt_namespace_id
        and parent_step.id = child.parent_step_attempt_id
      join tree on tree.id = parent_step.workflow_run_id
      where child.namespace_id = ${openWorkflowNamespaceId()}
    )
    select run.id, run.workflow_name, run.status,
      (select max(attempt.created_at) from openworkflow.step_attempts attempt
        where attempt.namespace_id = run.namespace_id
          and attempt.workflow_run_id = run.id) as last_step_at
    from openworkflow.workflow_runs run
    join tree on tree.id = run.id
    where run.namespace_id = ${openWorkflowNamespaceId()}
    order by run.created_at
  `)
  return result.rows
}

/**
 * Stop the worker, then start a new one. A stop waits for each execution in
 * progress, so a step that was in progress at a cancel has ended after it,
 * and each step that it led to shows in the step attempts.
 */
async function drainWorker() {
  await worker.stop()
  worker = runner.newWorker({ concurrency: 4 })
  await worker.start()
}

/** The time of the database, which the step attempts record. */
async function databaseNow(): Promise<Date> {
  const [row] = (
    await getSystemDb().execute<{ now: string }>(sql`select now() as now`)
  ).rows
  if (!row) throw new Error("The database gave no time")
  return new Date(row.now)
}

/**
 * Each run of the re-ingestion ended: the runs that the cancel found active
 * are canceled, a child run that ended before it is completed. No run
 * started a step after the cancel.
 */
async function expectStoppedAt(workspaceId: string, canceledAt: Date) {
  const tree = await runTree(workspaceId)
  expect(tree.map((run) => run.workflow_name)).toEqual(
    expect.arrayContaining([
      "workspace-upgrade-reingest",
      "workspace-upgrade-reingest-repository",
      "repository-ingestion-v2",
    ]),
  )
  for (const run of tree) {
    expect(["completed", "canceled"], run.workflow_name).toContain(run.status)
    if (
      [
        "workspace-upgrade-reingest",
        "workspace-upgrade-reingest-repository",
        "repository-ingestion-v2",
      ].includes(run.workflow_name)
    )
      expect(run.status, run.workflow_name).toBe("canceled")
    expect(
      run.last_step_at === null || new Date(run.last_step_at) < canceledAt,
      `${run.workflow_name} started a step after the cancel`,
    ).toBe(true)
  }
  // One upgrade run: the cancel queued no retry.
  expect(
    tree.filter((run) => run.workflow_name === "workspace-upgrade-reingest"),
  ).toHaveLength(1)
}

/** The files on the default branch of the Workspace repository. */
const publishedFiles = (workspaceIndex: number) =>
  git(
    join(remotes, contexts[workspaceIndex] ?? ""),
    "ls-tree",
    "-r",
    "--name-only",
    "main",
  )

/** A promise that the test lets go. */
function gate() {
  let release: () => void = () => undefined
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  return { held, release }
}

it(
  "cancels a queued automatic retry and its waiting repository run: no step runs, no model call, no retry",
  { timeout: 120_000 },
  async () => {
    // As a failed run with a temporary cause left the row (CTX-896): queued
    // again with an `autoRetry` record. Its upgrade run and a repository run
    // of it wait for a worker.
    await runScan()
    expect(await row(cancelQueued)).toMatchObject({
      status: "awaiting_operator",
    })
    const approvedAt = new Date().toISOString()
    await setRow(cancelQueued, {
      to: "queued",
      upgrade: { approvedAt, autoRetry: { failedRunId: "run_failed_before" } },
      workflowRunId: null,
    })
    const later = new Date(Date.now() + 3_600_000)
    const upgradeRun = await runner.runWorkflow(
      reingest.spec,
      { orgId: org.id, workspaceId: cancelQueued, key: await key() },
      {
        availableAt: later,
        idempotencyKey: `${upgradeJobId(cancelQueued, await key())}:${approvedAt}`,
      },
    )
    await runner.runWorkflow(
      repository.spec,
      {
        orgId: org.id,
        workspaceId: cancelQueued,
        upgradeRunId: upgradeRun.workflowRun.id,
        repository: otherSource,
        url: `https://github.com/${otherSource}`,
        githubConnectionId: connectionId,
        sha: "0".repeat(40),
        authorTime: approvedAt,
      },
      { availableAt: later },
    )
    expect((await runTree(cancelQueued)).map((run) => run.status)).toEqual([
      "pending",
      "pending",
    ])

    const canceled = await cancel(cancelQueued)
    expect(canceled).toMatchObject({
      status: 200,
      body: { status: "canceled", autoRetried: false, failureReason: null },
    })
    expect((await row(cancelQueued))?.upgrade.autoRetry).toBeUndefined()
    // Both runs ended before a worker claimed them: no step attempt. A
    // canceled run is never claimed.
    expect(await runTree(cancelQueued)).toEqual([
      expect.objectContaining({
        workflow_name: "workspace-upgrade-reingest",
        status: "canceled",
        last_step_at: null,
      }),
      expect.objectContaining({
        workflow_name: "workspace-upgrade-reingest-repository",
        status: "canceled",
        last_step_at: null,
      }),
    ])

    // A second cancel changes nothing.
    expect(await cancel(cancelQueued)).toMatchObject({
      status: 200,
      body: { status: "canceled" },
    })
    // A scan keeps the row canceled: it does not offer it again by itself.
    await runScan()
    expect(await row(cancelQueued)).toMatchObject({ status: "canceled" })
    expect(await runTree(cancelQueued)).toHaveLength(2)
    expect(modelCalls).not.toContain(cancelQueued)
    expect(await reingestRuns(cancelQueued)).toEqual([])
  },
)

it(
  "stops the ingestion run that a repository run starts after a cancel of its upgrade run",
  { timeout: 120_000 },
  async () => {
    // A repository run that a canceled upgrade run left: it starts its
    // ingestion run when nothing can stop it any more.
    const upgradeRun = await runner.runWorkflow(
      reingest.spec,
      { orgId: org.id, workspaceId: cancelQueued, key: await key() },
      { availableAt: new Date(Date.now() + 3_600_000) },
    )
    await runner.cancelWorkflowRun(upgradeRun.workflowRun.id)
    const orphan = await runner.runWorkflow(repository.spec, {
      orgId: org.id,
      workspaceId: cancelQueued,
      upgradeRunId: upgradeRun.workflowRun.id,
      repository: otherSource,
      url: `https://github.com/${otherSource}`,
      githubConnectionId: connectionId,
      sha: git(join(remotes, otherSource), "rev-parse", "main"),
      authorTime: new Date().toISOString(),
    })
    expect(await orphan.result({ timeoutMs: 60_000 })).toMatchObject({
      status: "failed",
      report: ["The ingestion run was canceled."],
    })
    const [ingestion, ...others] = await reingestRuns(cancelQueued)
    expect(others).toEqual([])
    expect(
      (await runTree(cancelQueued)).find((run) => run.id === ingestion),
    ).toMatchObject({ status: "canceled" })
    expect(modelCalls).not.toContain(cancelQueued)
  },
)

it(
  "cancels a running re-ingestion during a model step: no later step, no publish, no retry, and it can start again",
  { timeout: 420_000 },
  async () => {
    // The first model call of the Workspace waits until the test lets it go.
    const { held, release } = gate()
    let calls = 0
    server.use(
      http.post(MODEL_URL, async ({ request }) => {
        const body = (await request.clone().json()) as { workspaceId: string }
        if (body.workspaceId !== cancelRunning || calls++ > 0) return undefined
        await held
        return undefined
      }),
    )
    await runScan()
    expect(await row(cancelRunning)).toMatchObject({
      status: "awaiting_operator",
    })
    expect(await start(cancelRunning)).toMatchObject({ kind: "queued" })
    await expect
      .poll(() => calls, { timeout: 240_000, interval: 500 })
      .toBeGreaterThan(0)
    expect(await row(cancelRunning)).toMatchObject({ status: "running" })

    const canceled = await cancel(cancelRunning)
    const canceledAt = await databaseNow()
    expect(canceled).toMatchObject({
      status: 200,
      body: { status: "canceled", autoRetried: false, failureReason: null },
    })
    // The model step that was in progress ends now. Its run is canceled, so
    // the step records nothing and no next step starts.
    release()
    await drainWorker()

    await expectStoppedAt(cancelRunning, canceledAt)
    expect(calls).toBe(1)
    expect(modelCalls.filter((id) => id === cancelRunning)).toHaveLength(1)
    expect(publishedFiles(12)).not.toContain("knowledge/services/ledger.md")
    expect(await row(cancelRunning)).toMatchObject({
      status: "canceled",
      failureReason: null,
    })
    expect((await row(cancelRunning))?.upgrade.autoRetry).toBeUndefined()

    // A canceled re-ingestion starts again, and this run publishes.
    expect(await start(cancelRunning)).toMatchObject({ kind: "queued" })
    expect(await settled(cancelRunning)).toMatchObject({
      status: "completed",
      upgrade: {
        repositories: [
          expect.objectContaining({ repository: otherSource, status: "done" }),
        ],
      },
    })
    expect(publishedFiles(12)).toContain("knowledge/services/ledger.md")
    expect(await cancel(cancelRunning)).toMatchObject({ status: 409 })
  },
)
