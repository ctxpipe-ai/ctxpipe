import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

import { HttpResponse, http } from "msw"
import { OpenWorkflow } from "openworkflow"
import { expect, it } from "vitest"

import { withOrgIdContext } from "../../auth/withAuth.js"
import { withOrgDbContext } from "../../db/client.js"
import { connections } from "../../db/schema/connections.js"
import { reconcileWorkspaceWriteJob } from "../../models/workspace-write-jobs.js"
import { enqueueWriteJob } from "../../openworkflow/enqueue-workspace-write-commit.js"
import { openWorkflowNamespaceId } from "../../openworkflow/namespace.js"
import {
  type NativeHydrationFixture,
  withNativeHydrationFixture,
} from "../../test/native-hydration-fixture.js"
import { cancelWorkflowRunIfOpen } from "../../test/open-workflow-runs.js"
import { ensureOrgRepositoryForGitUrl } from "./ensure-org-repository.js"

it(
  "commits a bound connector's Markdown, binary asset and deletion once without changing its config",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        files: [
          { path: "notion/config.yaml", body: "version: 1\n" },
          { path: "notion/obsolete.md", body: "# Removed page\n" },
          { path: "knowledge/owner.md", body: "# Owner knowledge\n" },
        ],
      },
      async (f) => {
        const mirror = await createNotionMirrorBinding(f)
        const { getNotionBindingWithRepoByConnectionId } =
          await import("../../models/notion-connector.js")
        expect(
          await getNotionBindingWithRepoByConnectionId(
            f.org.id,
            mirror.connectionId,
          ),
        ).toMatchObject({
          repositoryId: mirror.repositoryId,
          repositoryGitUrl: "https://github.com/fixture/hydration-contract",
          githubConnectionId: f.connectionId,
        })
        const jobId = `wjob_${f.id}_mirror`
        const command = {
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          jobId,
          kind: "connector_mirror" as const,
          mirror,
          mergeFiles: [
            {
              path: "notion/page/index.md",
              content: "# Provider page\n![Asset](asset.png)\n",
            },
            {
              path: "notion/page/asset.png",
              content: "iVBORw0KGgoA/w==",
              encoding: "base64" as const,
            },
          ],
          mergeDeletePaths: ["notion/obsolete.md"],
        }
        for (const [index, file] of [
          { path: "notion/config.yaml", content: "version: 2" },
          { path: "knowledge/owner.md", content: "replaced" },
          { path: "notion/../knowledge/owner.md", content: "replaced" },
          {
            path: "notion/bad.png",
            content: "not base64!",
            encoding: "base64" as const,
          },
        ].entries()) {
          const invalidId = `${jobId}_invalid_${index}`
          const errors: Error[] = []
          expect(
            await withOrgIdContext(f.org, () =>
              enqueueWriteJob(
                {
                  ...command,
                  jobId: invalidId,
                  mergeFiles: [file],
                  mergeDeletePaths: [],
                },
                { error: (error) => errors.push(error) },
              ),
            ),
          ).toEqual({ started: false })
          expect(errors).toHaveLength(1)
          expect(
            await withOrgIdContext(f.org, () =>
              reconcileWorkspaceWriteJob(invalidId),
            ),
          ).toBeNull()
        }
        const { BackendPostgres } = await import("openworkflow/postgres")
        const { OpenWorkflow } = await import("openworkflow")
        const backend = await BackendPostgres.connect(f.databaseUrl, {
          namespaceId: openWorkflowNamespaceId(),
          runMigrations: false,
        })
        const runner = new OpenWorkflow({ backend })
        let worker: ReturnType<typeof runner.newWorker> | undefined
        try {
          expect(
            await withOrgIdContext(f.org, () =>
              enqueueWriteJob(command, {
                error: (error) => {
                  throw error
                },
              }),
            ),
          ).toEqual({ started: true })
          const queued = (
            await backend.listWorkflowRuns({ limit: 100 })
          ).data.find(
            (run) => (run.input as { jobId?: string })?.jobId === jobId,
          )
          expect(queued).toMatchObject({
            workflowName: "workspace-write-connector-mirror",
            input: { mirror: command.mirror, files: command.mergeFiles },
          })
          const {
            workspaceConnectorMirror,
            workspaceConnectorMirrorInputSchema,
          } =
            await import("../../openworkflow/workflows/workspace-connector-mirror.js")
          runner.implementWorkflow(
            workspaceConnectorMirror.spec,
            workspaceConnectorMirror.fn,
          )
          worker = runner.newWorker({ concurrency: 1 })
          await worker.start()
          await expect
            .poll(
              () =>
                withOrgIdContext(f.org, () =>
                  reconcileWorkspaceWriteJob(jobId),
                ),
              { timeout: 25_000 },
            )
            .toMatchObject({ status: "completed" })
          expect(
            execFileSync("git", [
              "--git-dir",
              f.remote,
              "show",
              "main:notion/page/asset.png",
            ]).toString("hex"),
          ).toBe("89504e470d0a1a0a00ff")
          expect(
            f.git("--git-dir", f.remote, "show", "main:notion/page/index.md"),
          ).toBe("# Provider page\n![Asset](asset.png)")
          expect(
            f.git("--git-dir", f.remote, "show", "main:notion/config.yaml"),
          ).toBe("version: 1")
          expect(
            f.git(
              "--git-dir",
              f.remote,
              "ls-tree",
              "-r",
              "--name-only",
              "main",
            ),
          ).toBe(
            "knowledge/owner.md\nnotion/config.yaml\nnotion/page/asset.png\nnotion/page/index.md",
          )
          const replay = await runner.runWorkflow(
            workspaceConnectorMirror.spec,
            workspaceConnectorMirrorInputSchema.parse(queued?.input),
          )
          expect(await replay.result({ timeoutMs: 15_000 })).toMatchObject({
            committed: true,
          })
          const unchanged = await runner.runWorkflow(
            workspaceConnectorMirror.spec,
            {
              ...workspaceConnectorMirrorInputSchema.parse(queued?.input),
              jobId: `${jobId}_unchanged`,
              revision: {
                ...(await f.resolveRevision()),
                access: "write-default",
              },
            },
          )
          expect(await unchanged.result({ timeoutMs: 15_000 })).toEqual({
            committed: false,
            reason: "no_changes",
          })
          expect(
            f.git(
              "--git-dir",
              f.remote,
              "rev-list",
              "--count",
              `${f.sha}..main`,
            ),
          ).toBe("1")
        } finally {
          await worker?.stop()
          await backend.stop()
        }
      },
    )
  },
)

async function createNotionMirrorBinding(f: NativeHydrationFixture) {
  const sourceId = `con_${f.id}_notion`
  const repo = await withOrgIdContext(f.org, () =>
    ensureOrgRepositoryForGitUrl({
      orgId: f.org.id,
      gitUrl: f.workspaceUrl,
      githubConnectionId: f.connectionId,
    }),
  )
  if (!repo) throw new Error("Fixture repository unavailable")
  await withOrgDbContext(f.org.id, (db) =>
    db.insert(connections).values({
      id: sourceId,
      orgId: f.org.id,
      type: "notion",
      config: {
        workspaceId: "provider-workspace",
        repositoryId: repo.id,
        branch: "main",
        enabled: true,
        setupPhase: "live",
      },
    }),
  )
  return {
    provider: "notion" as const,
    configBlobSha: f.git(
      "--git-dir",
      f.remote,
      "ls-tree",
      "--name-only",
      f.sha,
      "--",
      "notion/config.yaml",
    )
      ? f.git("--git-dir", f.remote, "rev-parse", `${f.sha}:notion/config.yaml`)
      : null,
    connectionId: sourceId,
    repositoryId: repo.id,
  }
}

it(
  "rejects a connector reset during credential issuance before publishing any files",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable", writeStatus: "writable" },
      async (f) => {
        const mirror = await createNotionMirrorBinding(f)
        const { resetNotionConnectorAfterMissingConfig } =
          await import("../../models/notion-connector.js")
        const { workspaceConnectorMirror } =
          await import("../../openworkflow/workflows/workspace-connector-mirror.js")
        const spec = {
          ...workspaceConnectorMirror.spec,
          retryPolicy: { maximumAttempts: 1 },
        }
        f.runner.implementWorkflow(spec, workspaceConnectorMirror.fn)
        f.onWriteCredentialRequest(() =>
          resetNotionConnectorAfterMissingConfig({
            orgId: f.org.id,
            connectionId: mirror.connectionId,
          }),
        )
        const worker = f.runner.newWorker({ concurrency: 1 })
        try {
          await worker.start()
          const handle = await f.runner.runWorkflow(spec, {
            orgId: f.org.id,
            workspaceId: f.workspaceId,
            jobId: `wjob_${f.id}_mirror_reset`,
            revision: { ...f.revision, access: "write-default" },
            mirror,
            files: [{ path: "notion/page.md", content: "# Provider page\n" }],
            deletePaths: [],
          })
          await expect(handle.result({ timeoutMs: 30_000 })).rejects.toThrow()
          const run = await f.backend.getWorkflowRun({
            workflowRunId: handle.workflowRun.id,
          })
          expect(run?.status).toBe("failed")
          expect(run?.error?.message).toContain(
            "Connector mirror binding changed",
          )
          expect(f.git("--git-dir", f.remote, "rev-parse", "main")).toBe(f.sha)
          // The reset came with the credential of the job ref push
          // (CTX-1235): no captured page left the worker.
          expect(
            f.git("--git-dir", f.remote, "for-each-ref", "refs/ctxpipe/write/"),
          ).toBe("")
        } finally {
          await worker.stop()
        }
      },
    )
  },
)

it(
  "retains a paused mirror's source, binary files and deletions and rejects invalid managed paths",
  { timeout: 30_000 },
  async () => {
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "missing", writeStatus: "read_only" },
      async (f) => {
        const mirror = await createNotionMirrorBinding(f)
        const jobId = `wjob_${f.id}_paused_mirror`
        const command = {
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          jobId,
          kind: "connector_mirror" as const,
          mirror,
          mergeFiles: [
            {
              path: "notion/asset.png",
              content: "iVBORw0KGgoA/w==",
              encoding: "base64" as const,
            },
          ],
          mergeDeletePaths: ["notion/old.md"],
        }
        expect(
          await withOrgIdContext(f.org, () =>
            enqueueWriteJob(command, {
              error: (error) => {
                throw error
              },
            }),
          ),
        ).toEqual({ started: true })
        expect(
          await withOrgIdContext(f.org, () =>
            reconcileWorkspaceWriteJob(jobId),
          ),
        ).toMatchObject({
          status: "paused",
          payload: {
            mirror,
            mergeFiles: command.mergeFiles,
            mergeDeletePaths: command.mergeDeletePaths,
          },
        })
        const invalidId = `${jobId}_invalid`
        const errors: Error[] = []
        expect(
          await withOrgIdContext(f.org, () =>
            enqueueWriteJob(
              {
                ...command,
                jobId: invalidId,
                mergeFiles: [
                  { path: "notion/config.yaml", content: "replace" },
                ],
              },
              { error: (error) => errors.push(error) },
            ),
          ),
        ).toEqual({ started: false })
        expect(errors).toHaveLength(1)
        expect(
          await withOrgIdContext(f.org, () =>
            reconcileWorkspaceWriteJob(invalidId),
          ),
        ).toBeNull()
        const { BackendPostgres } = await import("openworkflow/postgres")
        const backend = await BackendPostgres.connect(f.databaseUrl, {
          namespaceId: openWorkflowNamespaceId(),
          runMigrations: false,
        })
        try {
          expect(
            (await backend.listWorkflowRuns({ limit: 100 })).data.filter(
              (run) =>
                [jobId, invalidId].includes(
                  (run.input as { jobId?: string })?.jobId ?? "",
                ),
            ),
          ).toMatchObject([
            {
              workflowName: "workspace-write-connector-mirror",
              input: { jobId },
            },
          ])
        } finally {
          await backend.stop()
        }
      },
    )
  },
)

it.each([false, true])(
  "retains connector identity across semantic handoff; reset=%s",
  { timeout: 60_000 },
  async (reset) => {
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        files: [
          { path: "notion/page.md", body: "# Old page\n" },
          { path: "knowledge/owner.md", body: "# Original owner\n" },
        ],
      },
      async (f) => {
        const mirror = await createNotionMirrorBinding(f)
        const { workspaceConnectorMirror } =
          await import("../../openworkflow/workflows/workspace-connector-mirror.js")
        const { workspaceSemanticMerge } =
          await import("../../openworkflow/workflows/workspace-semantic-merge.js")
        const mirrorSpec = {
          ...workspaceConnectorMirror.spec,
          retryPolicy: { maximumAttempts: 1 },
        }
        f.runner.implementWorkflow(mirrorSpec, workspaceConnectorMirror.fn)
        const mergeSpec = {
          ...workspaceSemanticMerge.spec,
          retryPolicy: { maximumAttempts: 1 },
        }
        f.runner.implementWorkflow(mergeSpec, workspaceSemanticMerge.fn)
        const worker = f.runner.newWorker({ concurrency: 1 })
        let humanSha: string | undefined
        f.onWriteCredentialRequest(async () => {
          if (!humanSha) {
            f.git("reset", "--hard", f.sha)
            writeFileSync(
              join(f.directory, "knowledge/owner.md"),
              "# Updated owner\n",
            )
            f.git("add", "knowledge/owner.md")
            f.git("commit", "-m", "Concurrent owner update")
            f.git("push", f.remote, "HEAD:main")
            humanSha = f.git("rev-parse", "HEAD")
          }
          if (reset) {
            const { resetNotionConnectorAfterMissingConfig } =
              await import("../../models/notion-connector.js")
            await resetNotionConnectorAfterMissingConfig({
              orgId: f.org.id,
              connectionId: mirror.connectionId,
            })
          }
        })
        try {
          await worker.start()
          const handle = await f.runner.runWorkflow(mirrorSpec, {
            orgId: f.org.id,
            workspaceId: f.workspaceId,
            jobId: `wjob_${f.id}_handoff`,
            revision: { ...f.revision, access: "write-default" },
            mirror,
            files: [{ path: "notion/page.md", content: "# Updated page\n" }],
            deletePaths: [],
          })
          if (reset)
            await expect(handle.result({ timeoutMs: 30_000 })).rejects.toThrow()
          else
            expect(await handle.result({ timeoutMs: 30_000 })).toMatchObject({
              committed: true,
            })
          const children = (
            await f.backend.listWorkflowRuns({ limit: 100 })
          ).data.filter(
            (run) => run.workflowName === "workspace-write-semantic-merge",
          )
          expect(children).toHaveLength(reset ? 0 : 1)
          if (!reset) expect(children[0]?.input).toMatchObject({ mirror })
          if (reset) {
            const parent = await f.backend.getWorkflowRun({
              workflowRunId: handle.workflowRun.id,
            })
            expect(parent?.error?.message).toContain(
              "Connector mirror binding changed",
            )
          }
          expect(
            f.git("--git-dir", f.remote, "show", "main:knowledge/owner.md"),
          ).toBe("# Updated owner")
          expect(
            f.git("--git-dir", f.remote, "show", "main:notion/page.md"),
          ).toBe(reset ? "# Old page" : "# Updated page")
          expect(
            f.git(
              "--git-dir",
              f.remote,
              "rev-list",
              "--count",
              `${humanSha}..main`,
            ),
          ).toBe(reset ? "0" : "1")
        } finally {
          await worker.stop()
        }
      },
    )
  },
)

it(
  "pushes no job ref when the connector scope changes on the default branch during credential issuance",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        files: [
          { path: "notion/config.yaml", body: "version: 1\nresources: []\n" },
          { path: "notion/page.md", body: "# Original page\n" },
        ],
      },
      async (f) => {
        await f.runner.cancelWorkflowRun(f.handle.workflowRun.id)
        const mirror = await createNotionMirrorBinding(f)
        const { captureConnectorMirrorTarget } =
          await import("./capture-connector-mirror.js")
        const { parseEnv } = await import("../../config/env.js")
        const captured = await captureConnectorMirrorTarget({
          orgId: f.org.id,
          env: parseEnv(process.env),
          repositoryGitUrl: f.workspaceUrl,
          mirror,
        })
        const { workspaceConnectorMirror } =
          await import("../../openworkflow/workflows/workspace-connector-mirror.js")
        const spec = {
          ...workspaceConnectorMirror.spec,
          retryPolicy: { maximumAttempts: 1 },
        }
        f.runner.implementWorkflow(spec, workspaceConnectorMirror.fn)
        // An administrator narrows the scope after the acquire step, while
        // GitHub issues the credential of the job ref push (CTX-1235).
        let narrowed = false
        f.onWriteCredentialRequest(async () => {
          if (narrowed) return
          narrowed = true
          f.git("reset", "--hard", f.sha)
          writeFileSync(
            join(f.directory, "notion/config.yaml"),
            "version: 1\nresources:\n  - id: other-page\n    type: page\n",
          )
          f.git("add", "notion/config.yaml")
          f.git("commit", "-m", "Narrow the scope")
          f.git("push", f.remote, "HEAD:main")
        })
        const worker = f.runner.newWorker({ concurrency: 1 })
        try {
          await worker.start()
          const handle = await f.runner.runWorkflow(spec, {
            orgId: f.org.id,
            workspaceId: f.workspaceId,
            revision: captured.revision,
            mirror: captured.mirror,
            jobId: `wjob_${f.id}_narrowed`,
            files: [{ path: "notion/page.md", content: "# Private page\n" }],
            deletePaths: [],
          })
          await expect(handle.result({ timeoutMs: 30_000 })).rejects.toThrow()
          expect(narrowed).toBe(true)
          expect(
            (
              await f.backend.getWorkflowRun({
                workflowRunId: handle.workflowRun.id,
              })
            )?.error?.message,
          ).toContain("Connector scope changed")
          expect(
            f.git("--git-dir", f.remote, "for-each-ref", "refs/ctxpipe/write/"),
          ).toBe("")
          expect(
            f.git("--git-dir", f.remote, "show", "main:notion/page.md"),
          ).toBe("# Original page")
        } finally {
          await worker.stop()
        }
      },
    )
  },
)

it(
  "rejects a slow mirror captured before a newer config and mirror commit",
  { timeout: 45_000 },
  async () => {
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        semanticMergeResolution: {
          files: [{ path: "notion/page.md", content: null }],
        },
        files: [
          { path: "notion/config.yaml", body: "version: 1\nresources: []\n" },
          { path: "notion/page.md", body: "# Original page\n" },
        ],
      },
      async (f) => {
        await f.runner.cancelWorkflowRun(f.handle.workflowRun.id)
        const mirror = await createNotionMirrorBinding(f)
        const { captureConnectorMirrorTarget } =
          await import("./capture-connector-mirror.js")
        const { parseEnv } = await import("../../config/env.js")
        const captured = await captureConnectorMirrorTarget({
          orgId: f.org.id,
          env: parseEnv(process.env),
          repositoryGitUrl: f.workspaceUrl,
          mirror,
        })
        const { workspaceConnectorMirror } =
          await import("../../openworkflow/workflows/workspace-connector-mirror.js")
        const { workspaceSemanticMerge } =
          await import("../../openworkflow/workflows/workspace-semantic-merge.js")
        const spec = {
          ...workspaceConnectorMirror.spec,
          retryPolicy: { maximumAttempts: 1 },
        }
        f.runner.implementWorkflow(spec, workspaceConnectorMirror.fn)
        f.runner.implementWorkflow(
          workspaceSemanticMerge.spec,
          workspaceSemanticMerge.fn,
        )
        f.git("reset", "--hard", f.sha)
        writeFileSync(
          join(f.directory, "notion/config.yaml"),
          "version: 1\nresources:\n  - id: new-page\n    type: page\n",
        )
        f.git("add", "notion/config.yaml")
        f.git("commit", "-m", "Activate newer scope")
        f.git("push", f.remote, "HEAD:main")
        const newer = await captureConnectorMirrorTarget({
          orgId: f.org.id,
          env: parseEnv(process.env),
          repositoryGitUrl: f.workspaceUrl,
          mirror,
        })
        const worker = f.runner.newWorker({ concurrency: 1 })
        try {
          await worker.start()
          const current = await f.runner.runWorkflow(spec, {
            orgId: f.org.id,
            workspaceId: f.workspaceId,
            revision: newer.revision,
            mirror: newer.mirror,
            jobId: `wjob_${f.id}_new_scope`,
            files: [{ path: "notion/page.md", content: "# New scope page\n" }],
            deletePaths: [],
          })
          expect(await current.result({ timeoutMs: 15_000 })).toMatchObject({
            committed: true,
          })
          const newTip = f.git("--git-dir", f.remote, "rev-parse", "main")
          const stale = await f.runner.runWorkflow(spec, {
            orgId: f.org.id,
            workspaceId: f.workspaceId,
            revision: captured.revision,
            mirror: captured.mirror,
            jobId: `wjob_${f.id}_old_scope`,
            files: [],
            deletePaths: ["notion/page.md"],
          })
          await expect(stale.result({ timeoutMs: 20_000 })).rejects.toThrow()
          expect(
            (
              await f.backend.getWorkflowRun({
                workflowRunId: stale.workflowRun.id,
              })
            )?.error?.message,
          ).toContain("Connector scope changed")
          expect(f.git("--git-dir", f.remote, "rev-parse", "main")).toBe(newTip)
          expect(
            f.git("--git-dir", f.remote, "show", "main:notion/page.md"),
          ).toBe("# New scope page")
          expect(
            (await f.backend.listWorkflowRuns({ limit: 100 })).data.filter(
              (run) => run.workflowName === "workspace-write-semantic-merge",
            ),
          ).toHaveLength(0)
        } finally {
          for (const run of (await f.backend.listWorkflowRuns({ limit: 100 }))
            .data)
            if (!["completed", "failed", "canceled"].includes(run.status))
              await cancelWorkflowRunIfOpen(f.backend, run.id)
          await worker.stop()
        }
      },
    )
  },
)

/** A Notion page file at one version of the page. */
const notionPage = (lastEditedTime: string, text: string) =>
  `---\nsource: notion\ntype: page\nlastEditedTime: ${lastEditedTime}\n---\n\n# Page\n\n${text}\n`

/**
 * Answers each request to the merge model with an error, and counts them.
 * `onSubject` runs once, while the first write asks for its commit subject.
 */
function refuseMergeModel(
  f: NativeHydrationFixture,
  onSubject?: () => Promise<unknown>,
) {
  const merge = { requests: 0 }
  let interleave = onSubject
  f.server.use(
    http.post(
      "https://hydrate-model.test/v1/chat/completions",
      async ({ request }) => {
        const body = await request.clone().text()
        if (body.includes("three-way Git file conflicts")) {
          merge.requests++
          return HttpResponse.json({ error: "no merge" }, { status: 400 })
        }
        const run = interleave
        interleave = undefined
        await run?.()
        // The fixture answers the commit subject.
        return undefined
      },
    ),
  )
  return merge
}

/** Run `use` with a worker for mirror writes and their merge children. */
async function withNotionMirrorWorker(
  files: Array<{ path: string; body: string }>,
  use: (
    f: NativeHydrationFixture,
    write: (
      name: string,
      files: Array<{ path: string; content: string }>,
    ) => Promise<unknown>,
  ) => Promise<void>,
) {
  await withNativeHydrationFixture(
    {
      // The release of the merge lease goes to the production namespace.
      namespaceId: openWorkflowNamespaceId(),
      github: true,
      githubWriteView: "writable",
      writeStatus: "writable",
      files,
    },
    async (f) => {
      await f.runner.cancelWorkflowRun(f.handle.workflowRun.id)
      const mirror = await createNotionMirrorBinding(f)
      const { workspaceConnectorMirror } =
        await import("../../openworkflow/workflows/workspace-connector-mirror.js")
      const { workspaceSemanticMerge } =
        await import("../../openworkflow/workflows/workspace-semantic-merge.js")
      const runner = new OpenWorkflow({ backend: f.backend })
      const retryPolicy = { maximumAttempts: 1 }
      runner.implementWorkflow(
        { ...workspaceConnectorMirror.spec, retryPolicy },
        workspaceConnectorMirror.fn,
      )
      runner.implementWorkflow(
        { ...workspaceSemanticMerge.spec, retryPolicy },
        workspaceSemanticMerge.fn,
      )
      const worker = runner.newWorker({ concurrency: 12 })
      try {
        await worker.start()
        await use(f, async (name, changed) => {
          const handle = await runner.runWorkflow(
            workspaceConnectorMirror.spec,
            {
              orgId: f.org.id,
              workspaceId: f.workspaceId,
              jobId: `wjob_${f.id}_${name}`,
              revision: { ...f.revision, access: "write-default" },
              mirror,
              files: changed,
              deletePaths: [],
            },
          )
          return handle.result({ timeoutMs: 150_000 })
        })
      } finally {
        for (const run of (await f.backend.listWorkflowRuns({ limit: 200 }))
          .data)
          if (!["completed", "failed", "canceled"].includes(run.status))
            await cancelWorkflowRunIfOpen(f.backend, run.id)
        await worker.stop()
      }
    },
  )
}

it.each([
  ["older", "2026-03-03T00:00:00.000Z", "2026-03-04T00:00:00.000Z"],
  ["newer", "2026-03-04T00:00:00.000Z", "2026-03-03T00:00:00.000Z"],
])(
  "keeps the newer Notion page whole when the %s copy lands second, with no merge model",
  { timeout: 120_000 },
  async (_order, second, first) => {
    const path = "notion/pages/page--1/index.md"
    await withNotionMirrorWorker(
      [{ path, body: notionPage("2026-03-02T00:00:00.000Z", "Base.") }],
      async (f, write) => {
        // The other copy lands while this write makes its commit, so this
        // write loses the push race.
        const merge = refuseMergeModel(f, () =>
          write("first", [
            { path, content: notionPage(first, `Copy of ${first}.`) },
          ]),
        )
        await write("second", [
          { path, content: notionPage(second, `Copy of ${second}.`) },
        ])
        const newer = "2026-03-04T00:00:00.000Z"
        expect(f.git("--git-dir", f.remote, "show", `main:${path}`)).toBe(
          notionPage(newer, `Copy of ${newer}.`).trim(),
        )
        expect(merge.requests).toBe(0)
        // The second write lost the race: its merge child decided the file.
        expect(
          (await f.backend.listWorkflowRuns({ limit: 200 })).data.filter(
            (run) => run.workflowName === "workspace-write-semantic-merge",
          ),
        ).toHaveLength(1)
      },
    )
  },
)

it(
  "lands each write of a burst from one connector, also when all change one file with no time",
  { timeout: 180_000 },
  async () => {
    const table = "notion/databases/db--1/table.csv"
    const page = (index: number) => `notion/pages/page--${index}/index.md`
    await withNotionMirrorWorker(
      [{ path: table, body: "name\nbase\n" }],
      async (f, write) => {
        const merge = refuseMergeModel(f)
        const indexes = Array.from({ length: 12 }, (_, index) => index)
        await Promise.all(
          indexes.map((index) =>
            write(`burst_${index}`, [
              {
                path: page(index),
                content: notionPage("2026-03-04T00:00:00.000Z", `P${index}.`),
              },
              { path: table, content: `name\nrow ${index}\n` },
            ]),
          ),
        )
        for (const index of indexes)
          expect(
            f.git("--git-dir", f.remote, "show", `main:${page(index)}`),
          ).toContain(`P${index}.`)
        // One whole file of one write, not a mix of two.
        expect(f.git("--git-dir", f.remote, "show", `main:${table}`)).toMatch(
          /^name\nrow \d+$/,
        )
        expect(merge.requests).toBe(0)
      },
    )
  },
)
