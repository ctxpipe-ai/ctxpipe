import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { eq } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import { expect, it } from "vitest"
import { stringify } from "yaml"

import { withOrgIdContext } from "../../auth/withAuth.js"
import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { connections } from "../../db/schema/connections.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { upsertConnectionDirectory } from "../../models/connection-directory.js"
import { listGithubPrMirrorWorkspaceIds } from "../../models/github-pr-mirror.js"
import { githubPins } from "../../models/workspace-source-state.js"
import { listWorkspaceSourceRows } from "../../models/workspace-sources.js"
import { reconcileWorkspaceWriteJob } from "../../models/workspace-write-jobs.js"
import { createLogger, withLogger } from "../../observability/logger.js"
import { enqueueWriteJob } from "../../openworkflow/enqueue-workspace-write-commit.js"
import { openWorkflowNamespaceId } from "../../openworkflow/namespace.js"
import { findNewGithubPrBackfillLinks } from "../../openworkflow/workflows/github-sync-pull-request.js"
import { maybeEnqueueGithubRepositoryRename } from "../../routes/webhooks/github/github-repository-rename-events.js"
import {
  type NativeHydrationFixture,
  withNativeHydrationFixture,
} from "../../test/native-hydration-fixture.js"
import { enqueueSourceProjectionFollowUps } from "../workspace-sources/enqueue.js"
import { projectWorkspaceSources } from "../workspace-sources/project.js"
import {
  WORKSPACE_FORMAT_PATH,
  workspaceFormatFile,
} from "./workspace-format.js"

// The fixture answers GitHub for each repository of the `fixture` owner.
const ROOT = "context"
const SOURCE = "sources/github/fixture/billing.md"
const OTHER_SOURCE = "sources/github/fixture/ledger.md"
const INSTALLATION_ID = 123456789

/** A GitHub source file; the fixture puts in its connection id. */
const sourceFile = (repository: string, connection = "{{connectionId}}") =>
  `---\nprovider: github\nconnection: "${connection}"\nrepository: ${repository}\n---\n\nThe billing service.\n`

/** The id that GitHub gives the renamed repository. */
const REPOSITORY_ID = 4242

/** A mirror file as the pull request or issue mirror writes it. */
function mirror(repository: string, number: number, updatedAt: string) {
  const url = `https://github.com/${repository}/pull/${number}`
  return `---\n${stringify({ source: "github", number, repository, url, updatedAt })}---\n\n# Change ${number}\n`
}

const OLD = "2026-01-01T00:00:00Z"
const NEW = "2026-02-01T00:00:00Z"

/**
 * A Workspace at format 3 with two linked repositories, the extracted
 * knowledge of the first, and the mirrors of both. `fixture/billing` has a
 * mixed-case folder from before 2026-10-20 too, and two of its pull requests
 * are under the new name already: one newer and one older copy.
 */
function files(billing: string, connection?: string) {
  return [
    { path: WORKSPACE_FORMAT_PATH, body: workspaceFormatFile(3).content },
    { path: SOURCE, body: sourceFile(billing, connection) },
    { path: OTHER_SOURCE, body: sourceFile("fixture/ledger") },
    {
      path: "knowledge/services/billing.md",
      body: `---\n${stringify({ kind: "Service", name: "Billing", generated_by: "ctxpipe-extract", sources: [SOURCE] })}---\n# Billing\n`,
    },
    {
      path: `github/pulls/${billing.toLowerCase()}/1--11.md`,
      body: mirror(billing, 1, OLD),
    },
    {
      path: `github/pulls/${billing.replace("fixture", "Fixture")}/2--12.md`,
      body: mirror(billing, 2, OLD),
    },
    {
      path: `github/pulls/${billing.toLowerCase()}/3--13.md`,
      body: mirror(billing, 3, NEW),
    },
    {
      path: `github/pulls/${billing.toLowerCase()}/4--14.md`,
      body: mirror(billing, 4, OLD),
    },
    {
      path: `github/issues/${billing.toLowerCase()}/5.md`,
      body: mirror(billing, 5, OLD),
    },
    // Two pull requests that a webhook mirrored under the new name first.
    {
      path: "github/pulls/fixture/invoicing/3--13.md",
      body: mirror("fixture/invoicing", 3, OLD),
    },
    {
      path: "github/pulls/fixture/invoicing/4--14.md",
      body: mirror("fixture/invoicing", 4, NEW),
    },
    {
      path: "github/pulls/fixture/ledger/6--16.md",
      body: mirror("fixture/ledger", 6, OLD),
    },
  ].map((file) => ({ ...file, path: `${ROOT}/${file.path}` }))
}

/** The `repository` webhook of GitHub for a rename or a transfer. */
function renameWebhook(input: {
  action: "renamed" | "transferred"
  fromOwner: string
  fromName: string
  to: string
}) {
  const [owner = "", name = ""] = input.to.split("/")
  return {
    action: input.action,
    changes:
      input.action === "renamed"
        ? { repository: { name: { from: input.fromName } } }
        : { owner: { from: { organization: { login: input.fromOwner } } } },
    repository: {
      id: REPOSITORY_ID,
      name,
      full_name: input.to,
      owner: { login: owner },
    },
    installation: { id: INSTALLATION_ID },
  }
}

type Context = {
  f: NativeHydrationFixture
  git: (...args: string[]) => string
  tip: () => string
  show: (path: string) => string
  /**
   * Send the webhook, and wait until each job that it starts is done. GitHub
   * knows the repository as `github.current`, and redirects each old name of
   * `github.redirects` to it.
   */
  deliver: (
    payload: unknown,
    deliveryId: string,
    github?: { current: string; redirects: string[] },
    wait?: false,
  ) => Promise<string[]>
  /** Run `act` while no worker runs a job, then start the worker again. */
  whileStopped: (act: () => Promise<void>) => Promise<void>
  /** Wait until each job is done. */
  waitFor: (jobIds: readonly string[]) => Promise<void>
  /** A person pushes a commit; paths are below the root folder. */
  humanPush: (files: Record<string, string>) => void
  /** Write one pull request mirror file through the write broker. */
  mirrorWrite: (gitUrl: string, path: string) => Promise<string | undefined>
  /** Project the sources at the tip and run the follow-ups, as hydrate does. */
  projectTip: () => Promise<void>
  /** The unlink retraction runs of the Workspace. */
  retractions: () => Promise<unknown[]>
  billingPin: () => Promise<{ id: string; gitUrl: string } | undefined>
}

async function withRenameFixture(
  options: {
    billing: string
    /** The source names another GitHub connection of the org. */
    otherConnection?: true
    /** The text of the source file, in place of the default. */
    source?: string
  },
  check: (context: Context) => Promise<void>,
) {
  const otherConnectionId = `con_rename_old_owner_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  await withNativeHydrationFixture(
    {
      github: true,
      githubWriteView: "writable",
      writeStatus: "writable",
      rootPath: ROOT,
      files: files(
        options.billing,
        options.otherConnection ? otherConnectionId : undefined,
      ).map((file) =>
        options.source && file.path === `${ROOT}/${SOURCE}`
          ? { ...file, body: options.source }
          : file,
      ),
    },
    async (f) => {
      await f.handle.cancel()
      if (options.otherConnection) {
        // The installation of the old owner: it lost the repository.
        await withOrgDbContext(f.org.id, (db) =>
          db.insert(connections).values({
            id: otherConnectionId,
            orgId: f.org.id,
            type: "github",
            config: {
              installationId: 555,
              ingestAllRepositories: false,
              includeFutureRepos: false,
            },
          }),
        )
      }
      // An owner outside the installation: GitHub does not find it. The
      // installation of the old owner (when the source names it) lost the
      // repository.
      const baseHandlers = () =>
        f.server.use(
          http.get("https://api.github.com/repos/elsewhere/:repo", () =>
            HttpResponse.json({ message: "Not Found" }, { status: 404 }),
          ),
          http.post(
            "https://api.github.com/app/installations/555/access_tokens",
            () => HttpResponse.json({ message: "Not Found" }, { status: 404 }),
          ),
        )
      baseHandlers()
      // The webhook finds the connection of its installation in the
      // directory, as for a connection that the GitHub setup made.
      const [connection] = await withOrgDbContext(f.org.id, (db) =>
        db.select().from(connections).where(eq(connections.id, f.connectionId)),
      )
      if (!connection) throw new Error("The fixture has no GitHub connection")
      await upsertConnectionDirectory(connection)
      // The cache that hydrate writes; admission reads it.
      await withOrgDbContext(f.org.id, (db) =>
        db
          .update(workspaces)
          .set({ formatVersion: 3 })
          .where(eq(workspaces.id, f.workspaceId)),
      )
      const { BackendPostgres } = await import("openworkflow/postgres")
      const { OpenWorkflow } = await import("openworkflow")
      const { workspaceGithubRepositoryRename } =
        await import("../../openworkflow/workflows/workspace-github-repository-rename.js")
      const backend = await BackendPostgres.connect(f.databaseUrl, {
        namespaceId: openWorkflowNamespaceId(),
        runMigrations: false,
      })
      const { workspaceConnectorMirror } =
        await import("../../openworkflow/workflows/workspace-connector-mirror.js")
      const runner = new OpenWorkflow({ backend })
      runner.implementWorkflow(
        workspaceGithubRepositoryRename.spec,
        workspaceGithubRepositoryRename.fn,
      )
      runner.implementWorkflow(
        workspaceConnectorMirror.spec,
        workspaceConnectorMirror.fn,
      )
      let worker = runner.newWorker({ concurrency: 1 })
      await worker.start()
      const git = (...args: string[]) => f.git("--git-dir", f.remote, ...args)
      const tip = () => git("rev-parse", "refs/heads/main")
      const runsOf = async (name: string) =>
        (await backend.listWorkflowRuns({ limit: 1000 })).data.filter(
          (run) =>
            run.workflowName === name &&
            (run.input as { workspaceId?: string }).workspaceId ===
              f.workspaceId,
        )
      const renameJobs = async () =>
        (await runsOf("workspace-write-github-repository-rename")).map(
          (run) => (run.input as { jobId: string }).jobId,
        )
      try {
        const context: Context = {
          f,
          git,
          tip,
          show: (path) => git("show", `refs/heads/main:${ROOT}/${path}`),
          whileStopped: async (act) => {
            await worker.stop()
            await act()
            worker = runner.newWorker({ concurrency: 1 })
            await worker.start()
          },
          waitFor: async (jobIds) => {
            for (const id of jobIds)
              await expect
                .poll(
                  () =>
                    withOrgIdContext(
                      f.org,
                      async () =>
                        (await reconcileWorkspaceWriteJob(id))?.status,
                    ),
                  { timeout: 60_000 },
                )
                .toBe("completed")
          },
          deliver: async (payload, deliveryId, github, wait) => {
            // GitHub's answers of an earlier delivery do not stay.
            f.server.resetHandlers()
            baseHandlers()
            if (github) {
              // GitHub's answers for the check of the rename: a token for the
              // repository id, the repository by its id, and a redirect of
              // each old name.
              const repository = {
                id: REPOSITORY_ID,
                full_name: github.current,
              }
              f.server.use(
                http.post(
                  "https://api.github.com/app/installations/123456789/access_tokens",
                  async ({ request }) => {
                    const body = (await request.clone().json()) as {
                      repository_ids?: number[]
                    }
                    if (!body.repository_ids) return undefined
                    return HttpResponse.json(
                      {
                        token: "fixture-only-github-metadata-token",
                        expires_at: new Date(
                          Date.now() + 60 * 60 * 1000,
                        ).toISOString(),
                        permissions: { metadata: "read" },
                        repositories: body.repository_ids.includes(
                          REPOSITORY_ID,
                        )
                          ? [repository]
                          : [],
                      },
                      { status: 201 },
                    )
                  },
                ),
                http.get(
                  `https://api.github.com/repositories/${REPOSITORY_ID}`,
                  () => HttpResponse.json(repository),
                ),
                ...github.redirects.map((name) =>
                  http.get(`https://api.github.com/repos/${name}`, () =>
                    HttpResponse.json(repository),
                  ),
                ),
              )
            }
            const before = new Set(await renameJobs())
            // The webhook route gives the request logger.
            await withLogger(createLogger({}), () =>
              maybeEnqueueGithubRepositoryRename({
                payload,
                githubConnectionId: f.connectionId,
                deliveryId,
              }),
            )
            const started = (await renameJobs()).filter((id) => !before.has(id))
            if (wait !== false) await context.waitFor(started)
            return started
          },
          projectTip: async () => {
            const sha = tip()
            const sourceFiles = git(
              "ls-tree",
              "-r",
              "--name-only",
              sha,
              `${ROOT}/sources/`,
            )
              .split("\n")
              .filter(Boolean)
              .map((path) => ({
                path: path.slice(ROOT.length + 1),
                text: `${git("show", `${sha}:${path}`)}\n`,
              }))
            const projected = await withOrgIdContext(f.org, () =>
              projectWorkspaceSources({
                orgId: f.org.id,
                workspaceId: f.workspaceId,
                revision: sha,
                generation: 1,
                remote: { url: f.remote, connectionId: null },
                text: null,
                files: sourceFiles,
                env: parseEnv(process.env),
              }),
            )
            await enqueueSourceProjectionFollowUps({
              orgId: f.org.id,
              workspaceId: f.workspaceId,
              revision: sha,
              projected,
              format: 3,
            })
          },
          retractions: () => runsOf("workspace-write-unlink-retraction"),
          humanPush: (changes) => {
            const dir = mkdtempSync(join(tmpdir(), "repository-rename-"))
            const run = (...args: string[]) =>
              execFileSync("git", args, {
                cwd: dir,
                encoding: "utf8",
                env: {
                  ...process.env,
                  GIT_AUTHOR_NAME: "Person",
                  GIT_AUTHOR_EMAIL: "person@example.com",
                  GIT_COMMITTER_NAME: "Person",
                  GIT_COMMITTER_EMAIL: "person@example.com",
                },
              })
            try {
              run("clone", "--quiet", f.remote, ".")
              for (const [path, content] of Object.entries(changes)) {
                const full = join(dir, ROOT, path)
                mkdirSync(dirname(full), { recursive: true })
                writeFileSync(
                  full,
                  content.replaceAll("{{connectionId}}", f.connectionId),
                )
              }
              run("add", "-A")
              run("commit", "--quiet", "-m", "A change of a person")
              run("push", "--quiet", "origin", "HEAD:refs/heads/main")
            } finally {
              rmSync(dir, { recursive: true, force: true })
            }
          },
          mirrorWrite: async (gitUrl, path) => {
            const jobId = `wjob_mirror_${Date.now()}`
            const { started } = await withOrgIdContext(f.org, () =>
              enqueueWriteJob(
                {
                  orgId: f.org.id,
                  workspaceId: f.workspaceId,
                  jobId,
                  kind: "connector_mirror",
                  mirror: { provider: "github", gitUrl },
                  mergeFiles: [{ path, content: `# ${path}\n` }],
                },
                { error: () => {} },
              ),
            )
            expect(started).toBe(true)
            let status: string | undefined
            await expect
              .poll(
                async () => {
                  status = await withOrgIdContext(
                    f.org,
                    async () =>
                      (await reconcileWorkspaceWriteJob(jobId))?.status,
                  )
                  return status === "completed" || status === "failed"
                },
                { timeout: 60_000 },
              )
              .toBe(true)
            return status
          },
          billingPin: async () => {
            const row = (
              await listWorkspaceSourceRows({
                orgId: f.org.id,
                workspaceId: f.workspaceId,
              })
            ).find((candidate) => candidate.sourceKey === SOURCE)
            const [pin] = row ? githubPins(row) : []
            return pin && { id: pin.id, gitUrl: pin.gitUrl }
          },
        }
        await context.projectTip()
        await check(context)
      } finally {
        await worker.stop()
        await backend.stop()
      }
    },
  )
}

/**
 * The rename commit, and then the projection of it: the next mirror write
 * goes to the new name, and the link is the same link.
 */
async function expectRenamed(
  context: Context,
  input: {
    from: string
    to: string
    jobs: string[]
    base: string
    /** The connection that the source file names. */
    connection?: string
  },
) {
  const { f, git, show } = context
  const newUrl = `https://github.com/${input.to}`
  expect(input.jobs).toHaveLength(1)
  // One host commit on the base.
  expect(git("rev-parse", "refs/heads/main^")).toBe(input.base)
  const from = input.from.toLowerCase()
  expect(
    git("diff", "--name-status", input.base, "refs/heads/main")
      .split("\n")
      .sort(),
  ).toEqual(
    [
      `M\t${ROOT}/${SOURCE}`,
      `D\t${ROOT}/github/pulls/${from}/1--11.md`,
      `A\t${ROOT}/github/pulls/${input.to}/1--11.md`,
      `D\t${ROOT}/github/pulls/${input.from.replace("fixture", "Fixture")}/2--12.md`,
      `A\t${ROOT}/github/pulls/${input.to}/2--12.md`,
      `D\t${ROOT}/github/pulls/${from}/3--13.md`,
      `M\t${ROOT}/github/pulls/${input.to}/3--13.md`,
      // The copy under the new name is newer, so it stays as it is.
      `D\t${ROOT}/github/pulls/${from}/4--14.md`,
      `D\t${ROOT}/github/issues/${from}/5.md`,
      `A\t${ROOT}/github/issues/${input.to}/5.md`,
    ].sort(),
  )
  // Only the `repository` value of the source file changes.
  expect(show(SOURCE)).toBe(
    sourceFile(input.to, input.connection ?? f.connectionId).trimEnd(),
  )
  // A moved copy names the repository under its new name.
  expect(show(`github/pulls/${input.to}/1--11.md`)).toBe(
    mirror(input.to, 1, OLD).trimEnd(),
  )
  // The newer copy of the old folder wins over the older copy of the new one.
  expect(show(`github/pulls/${input.to}/3--13.md`)).toBe(
    mirror(input.to, 3, NEW).trimEnd(),
  )
  expect(show(`github/pulls/${input.to}/4--14.md`)).toBe(
    mirror(input.to, 4, NEW).trimEnd(),
  )
  expect(show("github/pulls/fixture/ledger/6--16.md")).toBe(
    mirror("fixture/ledger", 6, OLD).trimEnd(),
  )
  await expectSameLink(context, newUrl)
}

/**
 * The projection of the rename commit: no backfill, the same pin, no
 * retraction. Then the next mirror write lands under the new name.
 */
async function expectSameLink(context: Context, newUrl: string) {
  const { f, show } = context
  // Hydrate asks for the new links before it projects: the renamed
  // repository is not new, so it starts no backfill.
  const pin = await context.billingPin()
  expect(
    await withOrgIdContext(f.org, () =>
      findNewGithubPrBackfillLinks({
        orgId: f.org.id,
        workspaceId: f.workspaceId,
        workspaceUrl: f.revision.remote.url,
        gitUrls: [newUrl, "https://github.com/fixture/ledger"],
      }),
    ),
  ).toEqual([])
  await context.projectTip()
  // The link keeps its id and its SHAs under the new URL.
  expect(await context.billingPin()).toEqual({ id: pin?.id, gitUrl: newUrl })
  // A rename is not an unlink: no retraction of the knowledge.
  expect(await context.retractions()).toEqual([])
  expect(show("knowledge/services/billing.md")).toContain("# Billing")

  // The fan-out finds the Workspace by the new name, and the next mirror
  // write passes the scope check of the broker.
  expect(
    await listGithubPrMirrorWorkspaceIds({ orgId: f.org.id, gitUrl: newUrl }),
  ).toEqual([f.workspaceId])
  const folder = newUrl.slice("https://github.com/".length)
  const next = `github/pulls/${folder}/7--17.md`
  expect(await context.mirrorWrite(newUrl, next)).toBe("completed")
  expect(show(next)).toBe(`# ${next}`)
}

it("moves the mirrors and changes the source file of a renamed repository in one host commit", async () => {
  await withRenameFixture({ billing: "fixture/billing" }, async (context) => {
    const base = context.tip()
    const webhook = renameWebhook({
      action: "renamed",
      fromOwner: "fixture",
      fromName: "billing",
      to: "fixture/invoicing",
    })
    const github = {
      current: "fixture/invoicing",
      redirects: ["fixture/billing"],
    }
    const jobs = await context.deliver(webhook, "delivery-1", github)
    const renamed = context.tip()
    // A late copy of the rename before hydrate: the job plans on the renamed
    // tree, so it changes nothing.
    expect(
      await context.deliver(webhook, "delivery-late", github),
    ).toHaveLength(1)
    expect(context.tip()).toBe(renamed)
    await expectRenamed(context, {
      from: "fixture/billing",
      to: "fixture/invoicing",
      jobs,
      base,
    })

    // After hydrate, no Workspace links the old name: a redelivery and a
    // late copy start no job.
    const mirrored = context.tip()
    expect(await context.deliver(webhook, "delivery-1", github)).toEqual([])
    expect(await context.deliver(webhook, "delivery-2", github)).toEqual([])
    expect(context.tip()).toBe(mirrored)
  })
})

it("follows a transfer from an account of another installation", async () => {
  await withRenameFixture(
    { billing: "elsewhere/invoicing", otherConnection: true },
    async (context) => {
      const base = context.tip()
      const connection = context
        .show(SOURCE)
        .match(/connection: "([^"]+)"/)?.[1]
      expect(connection).not.toBe(context.f.connectionId)
      // GitHub sends the transfer to the installation of the new owner.
      const jobs = await context.deliver(
        renameWebhook({
          action: "transferred",
          fromOwner: "elsewhere",
          fromName: "invoicing",
          to: "fixture/invoicing",
        }),
        "delivery-3",
        { current: "fixture/invoicing", redirects: ["elsewhere/invoicing"] },
      )
      await expectRenamed(context, {
        from: "elsewhere/invoicing",
        to: "fixture/invoicing",
        jobs,
        base,
        connection,
      })
    },
  )
})

it("follows a second rename that comes before hydrate projects the first", async () => {
  await withRenameFixture({ billing: "fixture/billing" }, async (context) => {
    const github = {
      current: "fixture/receivables",
      redirects: ["fixture/billing", "fixture/invoicing"],
    }
    // GitHub gives the current name, so each webhook moves to it.
    expect(
      await context.deliver(
        renameWebhook({
          action: "renamed",
          fromOwner: "fixture",
          fromName: "billing",
          to: "fixture/invoicing",
        }),
        "delivery-5",
        { ...github, current: "fixture/invoicing" },
      ),
    ).toHaveLength(1)
    expect(
      await context.deliver(
        renameWebhook({
          action: "renamed",
          fromOwner: "fixture",
          fromName: "invoicing",
          to: "fixture/receivables",
        }),
        "delivery-6",
        github,
      ),
    ).toHaveLength(1)
    expect(context.show(SOURCE)).toContain("repository: fixture/receivables")
    expect(
      context.git(
        "ls-tree",
        "-r",
        "--name-only",
        "refs/heads/main",
        `${ROOT}/github/`,
      ),
    ).not.toMatch(/fixture\/(billing|invoicing)\//i)
    await expectSameLink(context, "https://github.com/fixture/receivables")
  })
})

it("follows a second rename that comes before the first job runs", async () => {
  await withRenameFixture({ billing: "fixture/billing" }, async (context) => {
    const jobs: string[] = []
    await context.whileStopped(async () => {
      jobs.push(
        ...(await context.deliver(
          renameWebhook({
            action: "renamed",
            fromOwner: "fixture",
            fromName: "billing",
            to: "fixture/invoicing",
          }),
          "delivery-8",
          { current: "fixture/invoicing", redirects: ["fixture/billing"] },
          false,
        )),
      )
      jobs.push(
        ...(await context.deliver(
          renameWebhook({
            action: "renamed",
            fromOwner: "fixture",
            fromName: "invoicing",
            to: "fixture/receivables",
          }),
          "delivery-9",
          {
            current: "fixture/receivables",
            redirects: ["fixture/billing", "fixture/invoicing"],
          },
          false,
        )),
      )
    })
    expect(jobs).toHaveLength(2)
    await context.waitFor(jobs)
    expect(context.show(SOURCE)).toContain("repository: fixture/receivables")
    expect(
      context.git(
        "ls-tree",
        "-r",
        "--name-only",
        "refs/heads/main",
        `${ROOT}/github/`,
      ),
    ).not.toMatch(/fixture\/(billing|invoicing)\//i)
    await expectSameLink(context, "https://github.com/fixture/receivables")
  })
})

it("follows the last rename when a repository gets its old name back before the jobs run", async () => {
  await withRenameFixture({ billing: "fixture/billing" }, async (context) => {
    const base = context.tip()
    const jobs: string[] = []
    await context.whileStopped(async () => {
      jobs.push(
        ...(await context.deliver(
          renameWebhook({
            action: "renamed",
            fromOwner: "fixture",
            fromName: "billing",
            to: "fixture/invoicing",
          }),
          "delivery-10",
          { current: "fixture/invoicing", redirects: ["fixture/billing"] },
          false,
        )),
      )
      // Now GitHub has the old name again, and redirects the second name.
      jobs.push(
        ...(await context.deliver(
          renameWebhook({
            action: "renamed",
            fromOwner: "fixture",
            fromName: "invoicing",
            to: "fixture/billing",
          }),
          "delivery-11",
          {
            current: "fixture/billing",
            redirects: ["fixture/billing", "fixture/invoicing"],
          },
          false,
        )),
      )
    })
    expect(jobs).toHaveLength(2)
    await context.waitFor(jobs)
    // Each job renames to the current name, so the source stays. The
    // mirrors under the middle name go back to the current name.
    expect(context.show(SOURCE)).toBe(
      sourceFile("fixture/billing", context.f.connectionId).trimEnd(),
    )
    expect(
      context.git("diff", "--name-status", base, "refs/heads/main"),
    ).not.toMatch(/sources\//)
    const tree = context.git(
      "ls-tree",
      "-r",
      "--name-only",
      "refs/heads/main",
      `${ROOT}/github/`,
    )
    expect(tree).not.toMatch(/fixture\/invoicing\//)
    expect(tree).toMatch(/fixture\/billing\/4--14\.md/)
  })
})

it("does not rewrite a source of a repository that reuses an old name", async () => {
  await withRenameFixture({ billing: "fixture/billing" }, async (context) => {
    await context.deliver(
      renameWebhook({
        action: "renamed",
        fromOwner: "fixture",
        fromName: "billing",
        to: "fixture/invoicing",
      }),
      "delivery-12",
      { current: "fixture/invoicing", redirects: ["fixture/billing"] },
    )
    await context.projectTip()
    // A person links a new repository with the old name.
    const reused = "sources/github/fixture/billing-new.md"
    context.humanPush({ [reused]: sourceFile("fixture/billing") })
    await context.projectTip()
    // The renamed repository gets another name. GitHub does not redirect
    // the reused name to it.
    const before = context.show(reused)
    expect(
      await context.deliver(
        renameWebhook({
          action: "renamed",
          fromOwner: "fixture",
          fromName: "invoicing",
          to: "fixture/receivables",
        }),
        "delivery-13",
        { current: "fixture/receivables", redirects: ["fixture/invoicing"] },
      ),
    ).toHaveLength(1)
    expect(context.show(SOURCE)).toContain("repository: fixture/receivables")
    expect(context.show(reused)).toBe(before)
  })
})

it("keeps the value of an alias of the repository value", async () => {
  await withRenameFixture(
    {
      billing: "fixture/billing",
      source:
        '---\nprovider: github\nconnection: "{{connectionId}}"\nrepository: &name fixture/billing\nref: *name\n---\n',
    },
    async (context) => {
      const base = context.tip()
      expect(
        await context.deliver(
          renameWebhook({
            action: "renamed",
            fromOwner: "fixture",
            fromName: "billing",
            to: "fixture/invoicing",
          }),
          "delivery-14",
          { current: "fixture/invoicing", redirects: ["fixture/billing"] },
        ),
      ).toHaveLength(1)
      expect(context.tip()).not.toBe(base)
      // Only `repository` changes: the alias becomes a copy of the old value.
      // The anchor stays on the new value, and nothing refers to it.
      expect(context.show(SOURCE)).toBe(
        `---\nprovider: github\nconnection: "${context.f.connectionId}"\nrepository: &name fixture/invoicing\nref: fixture/billing\n---`,
      )
    },
  )
})

it("changes nothing for a rename that GitHub does not confirm", async () => {
  await withRenameFixture({ billing: "fixture/billing" }, async (context) => {
    const base = context.tip()
    // A signed payload names the linked repository, but GitHub gives another
    // repository for the old name.
    expect(
      await context.deliver(
        renameWebhook({
          action: "renamed",
          fromOwner: "fixture",
          fromName: "billing",
          to: "fixture/invoicing",
        }),
        "delivery-7",
        { current: "fixture/invoicing", redirects: [] },
      ),
    ).toEqual([])
    expect(context.tip()).toBe(base)
  })
})

it("changes nothing for a rename of a repository that no source names", async () => {
  await withRenameFixture({ billing: "fixture/billing" }, async (context) => {
    const base = context.tip()
    expect(
      await context.deliver(
        renameWebhook({
          action: "renamed",
          fromOwner: "fixture",
          fromName: "payments",
          to: "fixture/invoicing",
        }),
        "delivery-4",
        { current: "fixture/invoicing", redirects: ["fixture/payments"] },
      ),
    ).toEqual([])
    expect(context.tip()).toBe(base)
    expect((await context.billingPin())?.gitUrl).toBe(
      "https://github.com/fixture/billing",
    )
  })
})
