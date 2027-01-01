import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { eq } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import { OpenWorkflow } from "openworkflow"
import { Pool } from "pg"
import { expect, it } from "vitest"

import { withOrgIdContext } from "../../auth/withAuth.js"
import { withOrgDbContext } from "../../db/client.js"
import { ownerUrlForMigrate } from "../../db/owner-migrate-url.js"
import { connections } from "../../db/schema/connections.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { upsertConnectionDirectory } from "../../models/connection-directory.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { reconcileWorkspaceWriteJob } from "../../models/workspace-write-jobs.js"
import { listOrgLinkedRepositories } from "../../models/workspaces.js"
import { enqueueWorkspaceTipCheck } from "../../openworkflow/enqueue-workspace-tip-check.js"
import { readGithubMirrorFiles } from "../../openworkflow/github-mirror-steps.js"
import { openWorkflowNamespaceId } from "../../openworkflow/namespace.js"
import {
  enqueueGithubMirrorRepairs,
  githubMirrorRepair,
} from "../../openworkflow/workflows/github-mirror-repair.js"
import { githubSyncIssue } from "../../openworkflow/workflows/github-sync-issue.js"
import { githubSyncPullRequest } from "../../openworkflow/workflows/github-sync-pull-request.js"
import { workspaceConnectorMirror } from "../../openworkflow/workflows/workspace-connector-mirror.js"
import { workspaceHydrate } from "../../openworkflow/workflows/workspace-hydrate.js"
import { workspaceSemanticMerge } from "../../openworkflow/workflows/workspace-semantic-merge.js"
import { workspaceTipCheck } from "../../openworkflow/workflows/workspace-tip-check.js"
import { maybeEnqueueGithubPrMirror } from "../../routes/webhooks/github/github-pr-mirror-events.js"
import { parseGithubPullRequestMarkdown } from "../../services/github/pull-request-mirror/converter.js"
import botComments from "../../services/github/pull-request-mirror/fixtures/bot-comments.json" with { type: "json" }
import {
  type NativeHydrationFixture,
  withNativeHydrationFixture,
} from "../../test/native-hydration-fixture.js"
import { cancelWorkflowRunIfOpen } from "../../test/open-workflow-runs.js"
import { linkGithubSourceFile } from "../workspace-sources/github-links.js"

const SOURCE_URL = "https://github.com/fixture/source-app"
const SECOND_URL = "https://github.com/fixture/second-workspace.git"
// The fixture puts its GitHub connection id in place of `{{connectionId}}`.
const SOURCES =
  'version: 1\nsources:\n  - id: linked-repositories\n    provider: github\n    connection: "{{connectionId}}"\n    repositories: [fixture/source-app]\n'
const FILES = [
  { path: ".ctxpipe/sources.yaml", body: SOURCES },
  { path: "knowledge/owner.md", body: "# Owner text\n" },
]
const pullPath = (number: number) =>
  `github/pulls/fixture/source-app/${number}--${number * 10}.md`

function connection<T>(nodes: T[]) {
  return { pageInfo: { hasNextPage: false }, nodes }
}

/** A merged pull request as one GraphQL page returns it, relations inline. */
function graphqlPull(number: number, overrides: Record<string, unknown> = {}) {
  return {
    databaseId: number * 10,
    number,
    url: `${SOURCE_URL}/pull/${number}`,
    title: `Ship change ${number}`,
    body: "",
    state: "MERGED",
    merged: true,
    isDraft: false,
    author: { login: "alice", __typename: "User" },
    baseRefName: "main",
    baseRefOid: "a".repeat(40),
    headRefName: `feature-${number}`,
    headRefOid: "b".repeat(40),
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-02T00:00:00.000Z",
    mergedAt: "2026-03-02T00:00:00.000Z",
    labels: connection([]),
    reviewRequests: connection([]),
    files: connection([{ path: "src/app.ts", changeType: "MODIFIED" }]),
    reviews: connection([]),
    comments: connection([]),
    reviewThreads: connection([]),
    ...overrides,
  }
}

type GraphqlRequest = { query: string; variables: Record<string, unknown> }

/** GitHub GraphQL for the source repository; records every request. */
function serveSourceGraphql(
  f: NativeHydrationFixture,
  input: {
    merged: number[]
    /** Pull requests closed without a merge. */
    unmerged?: number[]
    pageSize: number
    failOnce?: (request: GraphqlRequest) => boolean
    /** Fields of the pull requests that are read by number. */
    fields?: Record<string, unknown>
  },
) {
  const requests: GraphqlRequest[] = []
  const failed = new Set<string>()
  f.server.use(
    http.post("https://api.github.com/graphql", async ({ request }) => {
      const body = (await request.json()) as GraphqlRequest
      requests.push(body)
      const key = JSON.stringify(body.variables)
      if (input.failOnce?.(body) && !failed.has(key)) {
        failed.add(key)
        return HttpResponse.json({ errors: [{ message: "Fixture outage" }] })
      }
      if (body.query.includes("ClosedPullRequests")) {
        const start = body.variables.after
          ? Number(String(body.variables.after).slice("cursor-".length))
          : 0
        const end = start + input.pageSize
        return HttpResponse.json({
          data: {
            repository: {
              pullRequests: {
                pageInfo: {
                  hasNextPage: end < input.merged.length,
                  endCursor: `cursor-${end}`,
                },
                nodes: input.merged
                  .slice(start, end)
                  .map((number) => graphqlPull(number)),
              },
            },
          },
        })
      }
      const numbers = [...body.query.matchAll(/pr(\d+): pullRequest/g)].map(
        (match) => Number(match[1]),
      )
      return HttpResponse.json({
        data: {
          repository: Object.fromEntries(
            numbers.map((number) => [
              `pr${number}`,
              graphqlPull(number, {
                ...(input.unmerged?.includes(number)
                  ? { state: "CLOSED", merged: false, mergedAt: null }
                  : {}),
                ...input.fields,
              }),
            ]),
          ),
        },
      })
    }),
  )
  return requests
}

/** Cancel each open run, then stop the worker. */
async function stopAll(
  f: NativeHydrationFixture,
  worker: { stop: () => Promise<void> },
) {
  for (const run of (await f.backend.listWorkflowRuns({ limit: 200 })).data)
    if (!["completed", "failed", "canceled"].includes(run.status))
      await cancelWorkflowRunIfOpen(f.backend, run.id)
  await worker.stop()
}

function mergedWebhook(number: number, repository = "fixture/source-app") {
  return {
    action: "closed",
    pull_request: {
      number,
      merged: true,
      draft: false,
      state: "closed",
      updated_at: `2026-03-${String(number).padStart(2, "0")}T00:00:00Z`,
    },
    repository: { full_name: repository },
    installation: { id: 123456789 },
  }
}

const filesIn = (f: NativeHydrationFixture, remote: string) =>
  f.git("--git-dir", remote, "ls-tree", "-r", "--name-only", "refs/heads/main")

it(
  "mirrors merged pull requests into every Workspace whose linked repositories include the repository",
  { timeout: 240_000 },
  async () => {
    await withNativeHydrationFixture(
      {
        namespaceId: openWorkflowNamespaceId(),
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        files: FILES,
      },
      async (f) => {
        const requests = serveSourceGraphql(f, { merged: [7], pageSize: 20 })
        const byNumber = () =>
          requests.filter((request) =>
            request.query.includes("PullRequestsByNumber"),
          ).length
        // Webhooks route by installation through the directory, as after install.
        const [row] = await withOrgDbContext(f.org.id, (db) =>
          db
            .select()
            .from(connections)
            .where(eq(connections.id, f.connectionId)),
        )
        if (!row) throw new Error("Fixture connection missing")
        await upsertConnectionDirectory(row)

        // Workspace B starts with no linked repository.
        const workspaceA = f.workspaceId
        const workspaceB = `${f.workspaceId}_b`
        const sourceB = join(f.directory, "second-source")
        const remoteB = join(f.directory, "second.git")
        mkdirSync(join(sourceB, "knowledge"), { recursive: true })
        writeFileSync(join(sourceB, "knowledge/second.md"), "# Second\n")
        const gitB = (...args: string[]) =>
          execFileSync("git", args, { cwd: sourceB, encoding: "utf8" }).trim()
        gitB("init", "-b", "main")
        gitB("add", ".")
        gitB(
          "-c",
          "user.name=Contract",
          "-c",
          "user.email=contract@example.test",
          "commit",
          "-m",
          "Second workspace",
        )
        const shaB = gitB("rev-parse", "HEAD")
        gitB("clone", "--bare", "--no-local", sourceB, remoteB)
        f.git(
          "config",
          "--file",
          process.env.GIT_CONFIG_GLOBAL ?? "missing",
          "--add",
          `url.${remoteB}.insteadOf`,
          SECOND_URL,
        )
        await withOrgDbContext(f.org.id, (db) =>
          db.insert(workspaces).values({
            id: workspaceB,
            orgId: f.org.id,
            slug: "second",
            displayName: "Second",
            workspaceRepositoryUrl: SECOND_URL,
            githubConnectionId: f.connectionId,
            desiredSha: shaB,
            desiredGeneration: 1,
            desiredDefaultBranch: "main",
            indexedSha: shaB,
            writeStatus: "writable",
          }),
        )

        const runner = new OpenWorkflow({ backend: f.backend })
        runner.implementWorkflow(workspaceHydrate.spec, workspaceHydrate.fn)
        runner.implementWorkflow(workspaceTipCheck.spec, workspaceTipCheck.fn)
        runner.implementWorkflow(
          githubSyncPullRequest.spec,
          githubSyncPullRequest.fn,
        )
        runner.implementWorkflow(
          workspaceConnectorMirror.spec,
          workspaceConnectorMirror.fn,
        )
        const worker = runner.newWorker({ concurrency: 2 })
        const mirrorRuns = async () =>
          (await f.backend.listWorkflowRuns({ limit: 200 })).data.filter(
            (run) =>
              run.workflowName === "github-sync-pull-request" &&
              (run.input as { orgId?: string }).orgId === f.org.id,
          )
        const settledMirrors = async (count: number) => {
          await expect
            .poll(
              async () =>
                (await mirrorRuns()).filter((run) =>
                  ["completed", "failed"].includes(run.status),
                ).length,
              { timeout: 60_000, interval: 250 },
            )
            .toBe(count)
          return mirrorRuns()
        }
        const linkedTo = async (workspaceId: string) =>
          withOrgIdContext(f.org, async () =>
            (await listOrgLinkedRepositories(f.org.id))
              .filter((linked) => linked.workspaceId === workspaceId)
              .map((linked) => linked.gitUrl),
          )
        // A person merges a pull request that adds or removes the source file
        // of the repository: a commit on the remote of B, then a hydrate.
        const writeLink = async (action: "link" | "unlink") => {
          // The mirror commits to the remote too, so start from its tip.
          gitB("fetch", "--quiet", remoteB, "main")
          gitB("reset", "--hard", "--quiet", "FETCH_HEAD")
          const linked = linkGithubSourceFile({
            files: [],
            connectionId: f.connectionId,
            repository: { name: "fixture/source-app", ref: null },
          })
          for (const file of linked?.writes ?? []) {
            const path = join(sourceB, file.path)
            if (action === "link") {
              mkdirSync(dirname(path), { recursive: true })
              writeFileSync(path, file.content)
            } else gitB("rm", "-q", file.path)
          }
          gitB("add", ".")
          gitB(
            "-c",
            "user.name=Contract",
            "-c",
            "user.email=contract@example.test",
            "commit",
            "-m",
            `${action} source`,
          )
          gitB("push", remoteB, "main")
          await withOrgIdContext(f.org, () =>
            enqueueWorkspaceTipCheck(f.org.id, {
              error: (error) => {
                throw error
              },
            }),
          )
        }
        const webhook = (payload: unknown) =>
          maybeEnqueueGithubPrMirror({
            eventName: "pull_request",
            payload,
            githubConnectionId: f.connectionId,
          })
        try {
          await worker.start()

          // A's first hydrate learns the link declared in git and backfills it.
          await expect
            .poll(() => linkedTo(workspaceA), { timeout: 60_000 })
            .toEqual([SOURCE_URL])
          const [backfillA] = await settledMirrors(1)
          expect(backfillA).toMatchObject({
            status: "completed",
            input: { workspaceId: workspaceA, gitUrl: SOURCE_URL },
            output: { written: 1 },
          })
          expect(backfillA?.input).not.toHaveProperty("numbers")
          expect(filesIn(f, f.remote)).toContain(pullPath(7))

          // Linking B: its hydrate records the link and backfills B. The
          // access check of the projection reads the repository from GitHub
          // before it writes the source row of B. At that point no backfill
          // of B can exist: a backfill that runs before the row writes its
          // files without the sources stamp (CTX-854).
          // Each entry holds the backfills of B at one read before the row exists.
          const backfillsBeforeRow: string[][] = []
          let probe = true
          f.server.use(
            http.get(
              "https://api.github.com/repos/fixture/source-app",
              async () => {
                if (!probe || (await linkedTo(workspaceB)).length) return
                backfillsBeforeRow.push(
                  (await mirrorRuns())
                    .filter(
                      (run) =>
                        (run.input as { workspaceId: string }).workspaceId ===
                        workspaceB,
                    )
                    .map((run) => run.id),
                )
              },
            ),
          )
          await writeLink("link")
          await expect
            .poll(() => linkedTo(workspaceB), { timeout: 60_000 })
            .toEqual([SOURCE_URL])
          probe = false
          expect(backfillsBeforeRow.length).toBeGreaterThan(0)
          expect(backfillsBeforeRow.flat()).toEqual([])
          const backfills = await settledMirrors(2)
          expect(
            backfills.find(
              (run) =>
                (run.input as { workspaceId: string }).workspaceId ===
                workspaceB,
            ),
          ).toMatchObject({ status: "completed", output: { written: 1 } })
          expect(filesIn(f, remoteB)).toContain(pullPath(7))

          // A replayed delivery is one job per Workspace, one request each.
          await webhook(mergedWebhook(8))
          await webhook(mergedWebhook(8))
          const merged = (await settledMirrors(4)).filter((run) =>
            (run.input as { numbers?: number[] }).numbers?.includes(8),
          )
          expect(
            merged
              .map((run) => (run.input as { workspaceId: string }).workspaceId)
              .sort(),
          ).toEqual([workspaceA, workspaceB].sort())
          for (const run of merged)
            expect(run).toMatchObject({
              status: "completed",
              input: { connectionId: f.connectionId },
              output: { written: 1 },
            })
          expect(byNumber()).toBe(2)
          for (const remote of [f.remote, remoteB])
            expect(filesIn(f, remote)).toContain(pullPath(8))

          // A repository no Workspace links starts nothing.
          await webhook(mergedWebhook(8, "fixture/unlinked-app"))
          expect(await mirrorRuns()).toHaveLength(4)

          // Unlinking B: new pull requests stop, earlier files stay.
          await writeLink("unlink")
          await expect
            .poll(() => linkedTo(workspaceB), { timeout: 60_000 })
            .toEqual([])
          await webhook(mergedWebhook(9))
          const afterUnlink = (await settledMirrors(5)).filter((run) =>
            (run.input as { numbers?: number[] }).numbers?.includes(9),
          )
          expect(afterUnlink).toEqual([
            expect.objectContaining({
              status: "completed",
              input: expect.objectContaining({ workspaceId: workspaceA }),
            }),
          ])
          expect(filesIn(f, f.remote)).toContain(pullPath(9))
          const filesB = filesIn(f, remoteB)
          expect(filesB).not.toContain(pullPath(9))
          expect(filesB).toContain(pullPath(7))
          expect(filesB).toContain(pullPath(8))
        } finally {
          await stopAll(f, worker)
          await withOrgDbContext(f.org.id, (db) =>
            db.delete(workspaces).where(eq(workspaces.id, workspaceB)),
          )
        }
      },
    )
  },
)

it(
  "backfills one GitHub request per page and replays a stored page without calling GitHub",
  { timeout: 120_000 },
  async () => {
    await withNativeHydrationFixture(
      {
        namespaceId: openWorkflowNamespaceId(),
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        files: FILES,
      },
      async (f) => {
        await f.runner.cancelWorkflowRun(f.handle.workflowRun.id)
        const merged = Array.from({ length: 25 }, (_, index) => 30 - index)
        // The second page fails once, after the first page's step is stored.
        const requests = serveSourceGraphql(f, {
          merged,
          pageSize: 20,
          failOnce: (request) => request.variables.after === "cursor-20",
        })
        const runner = new OpenWorkflow({ backend: f.backend })
        runner.implementWorkflow(
          githubSyncPullRequest.spec,
          githubSyncPullRequest.fn,
        )
        runner.implementWorkflow(
          workspaceConnectorMirror.spec,
          workspaceConnectorMirror.fn,
        )
        const worker = runner.newWorker({ concurrency: 1 })
        try {
          await worker.start()
          const handle = await runner.runWorkflow(githubSyncPullRequest.spec, {
            orgId: f.org.id,
            workspaceId: f.workspaceId,
            gitUrl: SOURCE_URL,
          })
          await expect(handle.result({ timeoutMs: 60_000 })).resolves.toEqual({
            written: 25,
          })
          expect(requests.map((request) => request.variables.after)).toEqual([
            null,
            "cursor-20",
            "cursor-20",
          ])
          const attempts = (
            await f.backend.listStepAttempts({
              workflowRunId: handle.workflowRun.id,
            })
          ).data
            .filter((attempt) =>
              attempt.stepName.startsWith("mirror-github-pull-requests"),
            )
            .map((attempt) => [attempt.stepName, attempt.status])
          expect(attempts).toEqual(
            expect.arrayContaining([
              ["mirror-github-pull-requests:0", "completed"],
              ["mirror-github-pull-requests:1", "failed"],
              ["mirror-github-pull-requests:1", "completed"],
            ]),
          )
          expect(attempts).toHaveLength(3)
          const tree = filesIn(f, f.remote)
          for (const number of merged) expect(tree).toContain(pullPath(number))
        } finally {
          await stopAll(f, worker)
        }
      },
    )
  },
)

it(
  "mirrors a pull request closed without a merge on the merged path and skips an open one",
  { timeout: 120_000 },
  async () => {
    await withNativeHydrationFixture(
      {
        namespaceId: openWorkflowNamespaceId(),
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        files: FILES,
      },
      async (f) => {
        await f.runner.cancelWorkflowRun(f.handle.workflowRun.id)
        const requests = serveSourceGraphql(f, {
          merged: [],
          unmerged: [11],
          pageSize: 20,
        })
        const runner = new OpenWorkflow({ backend: f.backend })
        runner.implementWorkflow(
          githubSyncPullRequest.spec,
          githubSyncPullRequest.fn,
        )
        runner.implementWorkflow(
          workspaceConnectorMirror.spec,
          workspaceConnectorMirror.fn,
        )
        const worker = runner.newWorker({ concurrency: 1 })
        const sync = (number: number, state: "open" | "closed") =>
          runner.runWorkflow(githubSyncPullRequest.spec, {
            orgId: f.org.id,
            workspaceId: f.workspaceId,
            gitUrl: SOURCE_URL,
            numbers: [number],
            candidate: {
              state,
              draft: false,
              updatedAt: "2026-03-11T00:00:00Z",
            },
          })
        try {
          await worker.start()
          await expect(
            (await sync(12, "open")).result({ timeoutMs: 60_000 }),
          ).resolves.toEqual({ written: 0, skipped: "policy" })
          expect(requests).toHaveLength(0)

          await expect(
            (await sync(11, "closed")).result({ timeoutMs: 60_000 }),
          ).resolves.toEqual({ written: 1 })
          expect(filesIn(f, f.remote)).toContain(pullPath(11))
          const mirrored = f.git(
            "--git-dir",
            f.remote,
            "show",
            `refs/heads/main:${pullPath(11)}`,
          )
          expect(mirrored).toContain("state: closed")
          expect(mirrored).toContain("merged: false")
          expect(mirrored).toContain("mergedAt: null")
        } finally {
          await stopAll(f, worker)
        }
      },
    )
  },
)

it(
  "summarizes a long bot comment one time, and the next sync reuses the summary in the mirror (CTX-2134)",
  { timeout: 120_000 },
  async () => {
    await withNativeHydrationFixture(
      {
        namespaceId: openWorkflowNamespaceId(),
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        files: FILES,
      },
      async (f) => {
        await f.runner.cancelWorkflowRun(f.handle.workflowRun.id)
        const comment = (databaseId: number, login: string, body: string) => ({
          databaseId,
          url: `${SOURCE_URL}/pull/7#issuecomment-${databaseId}`,
          author: { login, __typename: login === "alice" ? "User" : "Bot" },
          body,
          createdAt: `2026-03-01T00:00:${databaseId}Z`,
        })
        const review = comment(11, "reviewer", botComments.reviewSummary.body)
        const fields = { comments: connection([review]) }
        serveSourceGraphql(f, { merged: [], pageSize: 20, fields })
        // The commit subject of the mirror uses the same endpoint.
        const summaryRequests: string[] = []
        f.server.use(
          http.post(
            "https://hydrate-model.test/v1/chat/completions",
            async ({ request }) => {
              const body = await request.text()
              if (!body.includes("You summarize one comment")) return
              summaryRequests.push(body)
              return HttpResponse.json({
                id: "summary",
                model: "fixture",
                choices: [
                  {
                    message: {
                      role: "assistant",
                      content: `- Summary ${summaryRequests.length}`,
                    },
                    finish_reason: "stop",
                  },
                ],
              })
            },
          ),
        )
        const runner = new OpenWorkflow({ backend: f.backend })
        runner.implementWorkflow(
          githubSyncPullRequest.spec,
          githubSyncPullRequest.fn,
        )
        runner.implementWorkflow(
          workspaceConnectorMirror.spec,
          workspaceConnectorMirror.fn,
        )
        const worker = runner.newWorker({ concurrency: 1 })
        const mirror = async () => {
          const handle = await runner.runWorkflow(githubSyncPullRequest.spec, {
            orgId: f.org.id,
            workspaceId: f.workspaceId,
            gitUrl: SOURCE_URL,
            numbers: [7],
          })
          await expect(handle.result({ timeoutMs: 60_000 })).resolves.toEqual({
            written: 1,
          })
          return f.git(
            "--git-dir",
            f.remote,
            "show",
            `refs/heads/main:${pullPath(7)}`,
          )
        }
        try {
          await worker.start()
          expect(await mirror()).toContain(
            `- Summary 1\n\n[Original comment](${SOURCE_URL}/pull/7#issuecomment-11)`,
          )
          // A person adds a comment. The bot comment did not change.
          fields.comments = connection([
            review,
            comment(12, "alice", "Fixed in the last commit."),
          ])
          const second = await mirror()
          expect(second).toContain("Fixed in the last commit.")
          expect(second).toContain("- Summary 1")
          expect(summaryRequests).toHaveLength(1)
          // After an unlink, the read stops the sync before a model call.
          const read = (gitUrl: string) =>
            readGithubMirrorFiles({
              orgId: f.org.id,
              workspaceId: f.workspaceId,
              gitUrl,
              paths: [pullPath(7)],
            })
          expect((await read(SOURCE_URL)).get(pullPath(7))).toContain(
            "- Summary 1",
          )
          await expect(
            read("https://github.com/fixture/unlinked-app"),
          ).rejects.toThrow("not linked to this Workspace")
        } finally {
          await stopAll(f, worker)
        }
      },
    )
  },
)

/**
 * Makes Postgres refuse the first `failures` inserts into a table, for rows
 * that match `condition` (SQL on `new`). A sequence is not transactional, so a
 * retry passes after that. `lift` removes the fault and closes the pool.
 */
async function refuseInserts(
  f: NativeHydrationFixture,
  input: { table: string; condition: string; failures: number },
) {
  const owner = new Pool({
    connectionString: ownerUrlForMigrate(f.databaseUrl),
  })
  const fault = `ctx854_fault_${f.id.replace(/[^a-z0-9]/gi, "_")}`
  await owner.query(`
    create sequence public.${fault}_seq;
    create function public.${fault}() returns trigger
    language plpgsql as $$
    begin
      if ${input.condition} then
        if nextval('public.${fault}_seq') <= ${input.failures} then
          raise exception 'The fixture refuses this insert';
        end if;
      end if;
      return new;
    end $$;
    create trigger ${fault} before insert on ${input.table}
      for each row execute function public.${fault}();
  `)
  let lifted = false
  return {
    owner,
    lift: async () => {
      if (lifted) return
      lifted = true
      await owner.query(`
        drop trigger ${fault} on ${input.table};
        drop function public.${fault}();
        drop sequence public.${fault}_seq;
      `)
      await owner.end()
    },
  }
}

const backfillRunsOf = async (f: NativeHydrationFixture) =>
  (await f.backend.listWorkflowRuns({ limit: 200 })).data.filter(
    (run) =>
      run.workflowName === "github-sync-pull-request" &&
      (run.input as { workspaceId?: string }).workspaceId === f.workspaceId,
  )

const hydrateSteps = async (f: NativeHydrationFixture) =>
  (
    await f.backend.listStepAttempts({
      workflowRunId: f.handle.workflowRun.id,
      limit: 1000,
    })
  ).data

const backfillFixture = {
  namespaceId: openWorkflowNamespaceId(),
  github: true,
  githubWriteView: "writable",
  writeStatus: "writable",
  files: FILES,
} as const

it(
  "enqueues the backfill of a new link when hydrate retries after it records the source row",
  { timeout: 120_000 },
  async () => {
    await withNativeHydrationFixture(backfillFixture, async (f) => {
      serveSourceGraphql(f, { merged: [7], pageSize: 20 })
      // The projection wrote the source row, so the retry sees the link as
      // known. Only the memoized output still names it.
      const fault = await refuseInserts(f, {
        table: "openworkflow.workflow_runs",
        condition: `new.workflow_name = 'github-sync-pull-request'
          and new.input->>'workspaceId' = '${f.workspaceId}'`,
        failures: 1,
      })
      try {
        await f.worker.start()
        await f.handle.result({ timeoutMs: 60_000 })
      } finally {
        await fault.lift()
      }
      expect(
        (await hydrateSteps(f))
          .filter((step) => step.status === "failed")
          .map((step) => step.stepName),
      ).toEqual(["enqueue-github-pr-backfills"])
      const backfills = await backfillRunsOf(f)
      try {
        expect(backfills.map((run) => run.input)).toEqual([
          { orgId: f.org.id, workspaceId: f.workspaceId, gitUrl: SOURCE_URL },
        ])
      } finally {
        for (const run of backfills)
          await cancelWorkflowRunIfOpen(f.backend, run.id)
      }
    })
  },
)

it(
  "projects the sources again and then enqueues the backfill when the first projection fails after the revision is active (CTX-854)",
  { timeout: 120_000 },
  async () => {
    await withNativeHydrationFixture(backfillFixture, async (f) => {
      serveSourceGraphql(f, { merged: [7], pageSize: 20 })
      // The commit makes the revision active before the projection. A retry
      // must still project, so that the row exists before the backfill runs.
      const fault = await refuseInserts(f, {
        table: "public.workspace_sources",
        condition: `new.workspace_id = '${f.workspaceId}'`,
        failures: 1,
      })
      try {
        await f.worker.start()
        await f.handle.result({ timeoutMs: 60_000 })
      } finally {
        await fault.lift()
      }
      expect(
        (await hydrateSteps(f))
          .filter((step) => step.status === "failed")
          .map((step) => step.stepName),
      ).toEqual(["project-workspace-sources"])
      const backfills = await backfillRunsOf(f)
      try {
        const rows = await listWorkspaceSourceRows({
          orgId: f.org.id,
          workspaceId: f.workspaceId,
        })
        expect(rows.map((row) => row.sourceKey)).toHaveLength(1)
        expect(backfills.map((run) => run.input)).toEqual([
          { orgId: f.org.id, workspaceId: f.workspaceId, gitUrl: SOURCE_URL },
        ])
        // The backfill exists only after the row it reads. The process sets the
        // time of the row, and the database sets the time of the run. These
        // two clocks can differ, so compare with the end of the step that
        // wrote the row: the database sets that time too.
        const projected = (await hydrateSteps(f)).find(
          (step) =>
            step.stepName === "project-workspace-sources" &&
            step.status === "completed",
        )
        expect(backfills[0]?.createdAt.getTime()).toBeGreaterThanOrEqual(
          projected?.finishedAt?.getTime() ?? Number.POSITIVE_INFINITY,
        )
      } finally {
        for (const run of backfills)
          await cancelWorkflowRunIfOpen(f.backend, run.id)
      }
    })
  },
)

it(
  "enqueues the backfill of a new link when the retry ends early because the desired SHA moved (CTX-854)",
  { timeout: 120_000 },
  async () => {
    await withNativeHydrationFixture(backfillFixture, async (f) => {
      serveSourceGraphql(f, { merged: [7], pageSize: 20 })
      // The enqueue fails until the desired SHA moves. The retry then ends
      // with `cas_discarded` before it reaches the enqueue step. A later
      // hydrate sees the link as known, so only the retry can enqueue it.
      const fault = await refuseInserts(f, {
        table: "openworkflow.workflow_runs",
        condition: `new.workflow_name = 'github-sync-pull-request'
          and new.input->>'workspaceId' = '${f.workspaceId}'`,
        failures: 1_000_000,
      })
      try {
        await f.worker.start()
        await expect
          .poll(
            async () =>
              (await hydrateSteps(f)).some(
                (step) =>
                  step.stepName === "enqueue-github-pr-backfills" &&
                  step.status === "failed",
              ),
            { timeout: 60_000, interval: 100 },
          )
          .toBe(true)
        await fault.owner.query(
          "update public.workspaces set desired_sha = $1 where id = $2",
          ["c".repeat(40), f.workspaceId],
        )
      } finally {
        await fault.lift()
      }
      await expect(f.handle.result({ timeoutMs: 60_000 })).resolves.toEqual({
        hydrated: false,
        reason: "cas_discarded",
      })
      const backfills = await backfillRunsOf(f)
      try {
        expect(backfills.map((run) => run.input)).toEqual([
          { orgId: f.org.id, workspaceId: f.workspaceId, gitUrl: SOURCE_URL },
        ])
      } finally {
        for (const run of backfills)
          await cancelWorkflowRunIfOpen(f.backend, run.id)
      }
    })
  },
)

/** Pull request #7 at one provider version, as GraphQL returns it. */
function pullAt(updatedAt: string, comments: string[]) {
  return graphqlPull(7, {
    body: "Authored text: move the nightly export to the job queue.",
    updatedAt,
    comments: connection(
      comments.map((body, index) => ({
        databaseId: 21 + index,
        url: `${SOURCE_URL}/pull/7#issuecomment-${21 + index}`,
        author: { login: "alice", __typename: "User" },
        body,
        createdAt: `2026-03-0${1 + index}T00:00:00Z`,
      })),
    ),
  })
}

const BASE = pullAt("2026-03-02T00:00:00.000Z", ["Keep the order."])
const OLDER = pullAt("2026-03-03T00:00:00.000Z", [
  "Keep the order.",
  "Approved.",
])
const NEWER = pullAt("2026-03-04T00:00:00.000Z", [
  "Keep the order.",
  "Approved.",
  "Follow-up is in the next pull request.",
])

type Pull = ReturnType<typeof pullAt>
type SyncResult = Awaited<ReturnType<typeof githubSyncPullRequest.fn>>

/**
 * Two syncs of pull request #7 overlap (ADR-047, ADR-031 revision
 * 2026-12-22). Run A reads `first` and builds its commit on the tip. While A
 * asks for its commit subject, `interleave` changes the default branch (run B
 * reads `second` and lands, or a host commit). Then A loses the push race.
 */
async function raceTwoSyncs(input: {
  first: Pull
  /**
   * `fetch`: the change comes while run A reads GitHub, before A reads the
   * tip; A then finds no change on its revision and writes on the new tip,
   * with no push race and no merge child.
   */
  at?: "fetch"
  interleave: (
    f: NativeHydrationFixture,
    sync: (pull: Pull) => Promise<SyncResult>,
  ) => Promise<void>
  check: (
    f: NativeHydrationFixture,
    result: {
      /** The result of run A, or the error of its failed run. */
      run: SyncResult | Error
      mergeRequests: number
      sync: (pull: Pull) => Promise<SyncResult>
    },
  ) => Promise<void>
}) {
  await withNativeHydrationFixture(
    {
      namespaceId: openWorkflowNamespaceId(),
      github: true,
      githubWriteView: "writable",
      writeStatus: "writable",
      files: FILES,
    },
    async (f) => {
      await f.runner.cancelWorkflowRun(f.handle.workflowRun.id)
      let pull: Pull = BASE
      let armed = false
      f.server.use(
        http.post("https://api.github.com/graphql", async () => {
          const answer = pull
          if (armed && input.at === "fetch") {
            armed = false
            await input.interleave(f, sync)
          }
          return HttpResponse.json({ data: { repository: { pr7: answer } } })
        }),
      )
      let mergeRequests = 0
      const runner = new OpenWorkflow({ backend: f.backend })
      const sync = async (next: Pull): Promise<SyncResult> => {
        pull = next
        const handle = await runner.runWorkflow(githubSyncPullRequest.spec, {
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          gitUrl: SOURCE_URL,
          numbers: [7],
        })
        return handle.result({ timeoutMs: 60_000 })
      }
      f.server.use(
        http.post(
          "https://hydrate-model.test/v1/chat/completions",
          async ({ request }) => {
            const body = await request.clone().text()
            if (body.includes("three-way Git file conflicts")) {
              mergeRequests++
              // A merge model answer must never reach a mirror file.
              return HttpResponse.json({ error: "no merge" }, { status: 400 })
            }
            if (!armed || input.at === "fetch") return undefined
            armed = false
            await input.interleave(f, sync)
            // The fixture answers the commit subject.
            return undefined
          },
        ),
      )
      runner.implementWorkflow(
        githubSyncPullRequest.spec,
        githubSyncPullRequest.fn,
      )
      runner.implementWorkflow(
        workspaceConnectorMirror.spec,
        workspaceConnectorMirror.fn,
      )
      runner.implementWorkflow(
        { ...workspaceSemanticMerge.spec, retryPolicy: { maximumAttempts: 1 } },
        workspaceSemanticMerge.fn,
      )
      const worker = runner.newWorker({ concurrency: 4 })
      try {
        await worker.start()
        await expect(sync(pull)).resolves.toEqual({ written: 1 })
        armed = true
        const run = await sync(input.first).catch((error: Error) => error)
        // Run A lost the push race and handed its write to the merge child.
        // A change before A read the tip gives no race.
        expect(
          (await f.backend.listWorkflowRuns({ limit: 200 })).data.filter(
            (child) =>
              child.workflowName === "workspace-write-semantic-merge" &&
              (child.input as { workspaceId?: string }).workspaceId ===
                f.workspaceId,
          ),
        ).toHaveLength(input.at === "fetch" ? 0 : 1)
        await input.check(f, { run, mergeRequests, sync })
      } finally {
        await stopAll(f, worker)
      }
    },
  )
}

const showPull = (f: NativeHydrationFixture) =>
  f.git("--git-dir", f.remote, "show", `refs/heads/main:${pullPath(7)}`)
const tipOf = (f: NativeHydrationFixture) =>
  f.git("--git-dir", f.remote, "rev-parse", "refs/heads/main")

it.each([
  ["the older render lands second", OLDER, NEWER],
  ["the newer render lands second", NEWER, OLDER],
])(
  "keeps the newest complete render byte for byte when %s, with no merge model",
  { timeout: 180_000 },
  async (_order, first, second) => {
    await raceTwoSyncs({
      first,
      interleave: async (_f, sync) => {
        await expect(sync(second)).resolves.toEqual({ written: 1 })
      },
      check: async (f, { run, mergeRequests, sync }) => {
        expect(mergeRequests).toBe(0)
        expect(run).toEqual({ written: 1 })
        const kept = showPull(f)
        expect(kept).toContain("Follow-up is in the next pull request.")
        expect(kept).toContain("updatedAt: 2026-03-04T00:00:00.000Z")
        expect(kept).not.toContain("<<<<<<<")
        expect(parseGithubPullRequestMarkdown(`${kept}\n`)).toMatchObject({
          number: 7,
        })
        // A clean sync of the newest version changes nothing: the file is
        // that render, byte for byte.
        const tip = tipOf(f)
        await expect(sync(NEWER)).resolves.toEqual({ written: 1 })
        expect(tipOf(f)).toBe(tip)
      },
    })
  },
)

it(
  "keeps the tip when a concurrent render of the same provider version landed first",
  { timeout: 180_000 },
  async () => {
    await raceTwoSyncs({
      first: NEWER,
      interleave: async (_f, sync) => {
        // The same provider version, rendered with other comments.
        const twin = pullAt("2026-03-04T00:00:00.000Z", [
          "Keep the order.",
          "Approved, with one edit.",
        ])
        await expect(sync(twin)).resolves.toEqual({ written: 1 })
      },
      check: async (f, { run, mergeRequests }) => {
        expect(mergeRequests).toBe(0)
        expect(run).toEqual({ written: 1 })
        expect(showPull(f)).toContain("Approved, with one edit.")
        expect(showPull(f)).not.toContain("Follow-up")
      },
    })
  },
)

it(
  "does not bring back a pull request file that another writer removed during the sync",
  { timeout: 180_000 },
  async () => {
    await raceTwoSyncs({
      first: NEWER,
      interleave: async (f) => {
        // A host cleanup removes the mirror file on the default branch.
        f.git("fetch", "--quiet", f.remote, "main")
        f.git("reset", "--hard", "--quiet", "FETCH_HEAD")
        f.git("rm", "-q", pullPath(7))
        f.git("commit", "-q", "-m", "Remove the pull request mirror")
        f.git("push", "--quiet", f.remote, "HEAD:main")
      },
      check: async (f, { run, mergeRequests }) => {
        expect(mergeRequests).toBe(0)
        expect(run).toEqual({ written: 1 })
        expect(filesIn(f, f.remote)).not.toContain(pullPath(7))
      },
    })
  },
)

it(
  "keeps the newer render when a sync with no change writes again on a moved tip",
  { timeout: 180_000 },
  async () => {
    await raceTwoSyncs({
      // Run A reads the version that the tip already has.
      first: BASE,
      at: "fetch",
      interleave: async (_f, sync) => {
        await expect(sync(NEWER)).resolves.toEqual({ written: 1 })
      },
      check: async (f, { run, mergeRequests, sync }) => {
        expect(mergeRequests).toBe(0)
        expect(run).toEqual({ written: 1 })
        expect(showPull(f)).toContain("Follow-up is in the next pull request.")
        const tip = tipOf(f)
        await expect(sync(NEWER)).resolves.toEqual({ written: 1 })
        expect(tipOf(f)).toBe(tip)
      },
    })
  },
)

it(
  "stops with a visible reason when another write leaves the file with no known order, and the next sync repairs it",
  { timeout: 180_000 },
  async () => {
    // The label of a merge that had no model answer (before ADR-031,
    // revision 2026-12-22).
    const MARKED =
      "<<<<<<< default branch\nA\n=======\nB\n>>>>>>> ctxpipe write (the merge model gave no answer; keep the correct lines and remove these markers)\n"
    await raceTwoSyncs({
      first: NEWER,
      interleave: async (f) => {
        // Another write leaves conflict markers in the file: no update time
        // tells which version is newer.
        f.git("fetch", "--quiet", f.remote, "main")
        f.git("reset", "--hard", "--quiet", "FETCH_HEAD")
        writeFileSync(
          join(f.directory, pullPath(7)),
          `${showPull(f).replace("---\n", `---\n${MARKED}`)}\n`,
        )
        f.git("commit", "-q", "-am", "Leave conflict markers")
        f.git("push", "--quiet", f.remote, "HEAD:main")
      },
      check: async (f, { run, mergeRequests, sync }) => {
        expect(mergeRequests).toBe(0)
        expect(run).toBeInstanceOf(Error)
        // The file keeps its version, and the job names the path.
        expect(showPull(f)).toContain(MARKED.trim())
        const [mirror] = (
          await f.backend.listWorkflowRuns({ limit: 200 })
        ).data.filter(
          (child) =>
            child.workflowName === "workspace-write-connector-mirror" &&
            child.status === "failed",
        )
        if (!mirror) throw new Error("No failed mirror run")
        const { jobId } = mirror.input as { jobId: string }
        const job = await withOrgIdContext(f.org, () =>
          reconcileWorkspaceWriteJob(jobId),
        )
        expect(job).toMatchObject({
          status: "failed",
          payload: {
            failureReason: expect.stringContaining(
              `${pullPath(7)} at the same time`,
            ),
          },
        })
        // The next sync finds the file unchanged since it read it: the
        // complete render repairs it.
        await expect(sync(NEWER)).resolves.toEqual({ written: 1 })
        expect(showPull(f)).not.toContain("<<<<<<<")
        expect(showPull(f)).toContain("Follow-up is in the next pull request.")
      },
    })
  },
)

/** A file that a merge with no model answer left with markers. */
const damaged = (title: string) =>
  `---\nsource: github\n<<<<<<< default branch\nupdatedAt: 2026-03-02T00:00:00.000Z\n=======\nupdatedAt: 2026-03-01T00:00:00.000Z\n>>>>>>> ctxpipe write (the merge model gave no answer; keep the correct lines and remove these markers)\n---\n\n# ${title}\n`

const repairRunsOf = async (f: NativeHydrationFixture) =>
  (await f.backend.listWorkflowRuns({ limit: 200 })).data.filter(
    (run) => run.workflowName === "github-mirror-repair",
  )

it(
  "copies a damaged pull request and issue from GitHub again after a hydrate, with no action of a person (CTX-1104)",
  { timeout: 180_000 },
  async () => {
    const issuePath = "github/issues/fixture/source-app/8.md"
    await withNativeHydrationFixture(
      {
        ...backfillFixture,
        files: [
          {
            path: ".ctxpipe/sources.yaml",
            body: `${SOURCES}  - id: no-connection\n    provider: github\n    connection: con_missing\n    repositories: [fixture/no-connection]\n`,
          },
          { path: pullPath(7), body: damaged("Pull request") },
          { path: issuePath, body: damaged("Issue") },
          // GitHub has no pull request with this number.
          { path: pullPath(5), body: damaged("Missing") },
          // A person wrote this conflict on GitHub: it is not damage.
          {
            path: pullPath(6),
            body: `---\nsource: github\n---\n\n# Pull request\n\n${damaged("Text")}`,
          },
          // Not a file name of the mirror.
          {
            path: "github/pulls/fixture/source-app/7--notes.md",
            body: damaged("Notes"),
          },
          {
            path: "github/issues/fixture/source-app/8.notes.md",
            body: damaged("Notes"),
          },
          // No source of the Workspace has this repository.
          {
            path: "github/pulls/fixture/unlinked-app/9--90.md",
            body: damaged("Unlinked"),
          },
          // The connection of this source does not exist.
          {
            path: "github/pulls/fixture/no-connection/9--90.md",
            body: damaged("No connection"),
          },
        ],
      },
      async (f) => {
        /** The queries that read one item by its number. */
        const reads: string[] = []
        f.server.use(
          http.post("https://api.github.com/graphql", async ({ request }) => {
            const { query, variables } =
              (await request.json()) as GraphqlRequest
            const empty = { pageInfo: { hasNextPage: false }, nodes: [] }
            // The backfills of the new link find nothing.
            if (query.includes("ClosedPullRequests"))
              return HttpResponse.json({
                data: { repository: { pullRequests: empty } },
              })
            if (query.includes("GithubIssuePage"))
              return HttpResponse.json({
                data: { repository: { issues: empty } },
              })
            if (query.includes("query GithubIssue(")) {
              reads.push(`issue ${variables.number}`)
              return HttpResponse.json({
                data: {
                  repository: {
                    issue: {
                      id: "I_8",
                      number: 8,
                      url: `${SOURCE_URL}/issues/8`,
                      title: "Problem 8",
                      body: "Steps to see it.",
                      state: "OPEN",
                      stateReason: null,
                      createdAt: "2026-03-01T00:00:00Z",
                      updatedAt: "2026-03-02T00:00:00Z",
                      closedAt: null,
                      author: { login: "alice", __typename: "User" },
                      labels: { nodes: [] },
                      assignees: { nodes: [] },
                      comments: empty,
                      closedByPullRequestsReferences: { nodes: [] },
                    },
                  },
                },
              })
            }
            const number = Number(/pr(\d+): pullRequest/.exec(query)?.[1])
            reads.push(`pull ${number}`)
            return HttpResponse.json(
              number === 7
                ? { data: { repository: { pr7: graphqlPull(7) } } }
                : {
                    data: { repository: { [`pr${number}`]: null } },
                    errors: [
                      {
                        type: "NOT_FOUND",
                        path: ["repository", `pr${number}`],
                        message: "Could not resolve to a PullRequest",
                      },
                    ],
                  },
            )
          }),
        )
        await f.worker.start()
        await f.handle.result({ timeoutMs: 60_000 })
        // The hydrate worker has no mirror workflow: each claim of a run by it
        // doubles the delay of that run.
        await f.worker.stop()

        const [repair, ...others] = await repairRunsOf(f)
        expect(others).toEqual([])
        const input = repair?.input as { items: unknown[] }
        expect(input).toMatchObject({
          workspaceId: f.workspaceId,
          gitUrl: SOURCE_URL,
        })
        expect(input.items).toHaveLength(3)
        expect(input.items).toEqual(
          expect.arrayContaining([
            { folder: "pulls", number: 7 },
            { folder: "pulls", number: 5 },
            { folder: "issues", number: 8 },
          ]),
        )

        // A worker of an earlier release has the two syncs and no repair. It
        // gives the run back, and it reads no item.
        const earlier = new OpenWorkflow({ backend: f.backend })
        const current = new OpenWorkflow({ backend: f.backend })
        for (const runner of [earlier, current]) {
          runner.implementWorkflow(
            githubSyncPullRequest.spec,
            githubSyncPullRequest.fn,
          )
          runner.implementWorkflow(githubSyncIssue.spec, githubSyncIssue.fn)
        }
        current.implementWorkflow(
          githubMirrorRepair.spec,
          githubMirrorRepair.fn,
        )
        current.implementWorkflow(
          workspaceConnectorMirror.spec,
          workspaceConnectorMirror.fn,
        )
        const earlierWorker = earlier.newWorker({ concurrency: 1 })
        await earlierWorker.start()
        try {
          await expect
            .poll(async () => (await repairRunsOf(f)).map((run) => run.error), {
              timeout: 60_000,
              interval: 250,
            })
            .toEqual([
              { message: expect.stringContaining("is not registered") },
            ])
        } finally {
          await earlierWorker.stop()
        }
        expect(reads).toEqual([])

        const worker = current.newWorker({ concurrency: 2 })
        try {
          await worker.start()
          await expect
            .poll(
              async () => (await repairRunsOf(f)).map((run) => run.output),
              { timeout: 90_000, interval: 250 },
            )
            .toEqual([{ written: 2 }])
          expect(reads.sort()).toEqual(["issue 8", "pull 5", "pull 7"])
          expect(showPull(f)).not.toContain("<<<<<<<")
          expect(
            parseGithubPullRequestMarkdown(`${showPull(f)}\n`),
          ).toMatchObject({ number: 7, title: "Ship change 7" })
          const issue = f.git(
            "--git-dir",
            f.remote,
            "show",
            `refs/heads/main:${issuePath}`,
          )
          expect(issue).not.toContain("<<<<<<<")
          expect(issue).toContain("Problem 8")
        } finally {
          await stopAll(f, worker)
        }
      },
    )
  },
)

it(
  "starts one bounded repair for a day, and reads GitHub no more when the source goes away before a retry (CTX-1104)",
  { timeout: 120_000 },
  async () => {
    await withNativeHydrationFixture(
      { ...backfillFixture, units: 1 },
      async (f) => {
        await f.publish()
        // Only the worker of this test can claim the second attempt.
        await f.worker.stop()
        // Many made-up files: items of the source, and other repositories.
        const files = Array.from(
          { length: 30 },
          (_, index) => index + 1,
        ).flatMap((number) => [
          { path: pullPath(number), content: damaged("Made up") },
          {
            path: `github/issues/fixture/unlinked-${number}/1.md`,
            content: damaged("Made up"),
          },
        ])
        const target = { orgId: f.org.id, workspaceId: f.workspaceId }
        await enqueueGithubMirrorRepairs({ ...target, files })
        await enqueueGithubMirrorRepairs({
          ...target,
          files: files.slice(-10),
        })
        const [repair, ...others] = await repairRunsOf(f)
        expect(others).toEqual([])
        expect(repair?.input).toHaveProperty("items.length", 20)

        let reads = 0
        f.server.use(
          http.post("https://api.github.com/graphql", async ({ request }) => {
            // The backfill of the same source reads with a different query.
            if ((await request.text()).includes("PullRequestsByNumber")) reads++
            // The source goes away during the read, and the read fails.
            await replaceWorkspaceSourceRows({
              ...target,
              revision: f.sha,
              rows: [],
            })
            return HttpResponse.json({
              errors: [{ message: "Fixture outage" }],
            })
          }),
        )
        const runner = new OpenWorkflow({ backend: f.backend })
        runner.implementWorkflow(githubMirrorRepair.spec, githubMirrorRepair.fn)
        const worker = runner.newWorker({ concurrency: 1 })
        try {
          await worker.start()
          await expect
            .poll(
              async () => (await repairRunsOf(f)).map((run) => run.output),
              { timeout: 60_000, interval: 250 },
            )
            .toEqual([{ written: 0, skipped: "no_source" }])
          expect(reads).toBe(1)
        } finally {
          await stopAll(f, worker)
        }
      },
    )
  },
)
