import { eq, sql } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import { BackendPostgres } from "openworkflow/postgres"
import { expect, it, vi } from "vitest"

import { withOrgIdContext } from "../../auth/withAuth.js"
import { getSystemDb, withOrgDbContext } from "../../db/client.js"
import { knowledgeBranchHeads } from "../../db/schema/knowledge_state.js"
import { repositories } from "../../db/schema/repositories.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { WRITE_STATUS_REASONS } from "../../domain/workspaces/write-status.js"
import {
  insertWorkspaceUpgradeRow,
  transitionWorkspaceUpgradeRow,
} from "../../models/workspace-upgrades.js"
import {
  getWorkspaceById,
  persistSandboxInstance,
} from "../../models/workspaces.js"
import { openWorkflowNamespaceId } from "../../openworkflow/namespace.js"
import { workspaceTipCheck } from "../../openworkflow/workflows/workspace-tip-check.js"
import { GIT_REMOTE_ACCESS_MESSAGES } from "../../services/git/clone-tree.js"
import { withNativeHydrationFixture } from "../../test/native-hydration-fixture.js"
import { workspaceHttpApp } from "../../test/workspace-http-fixture.js"
import { insertLinkedRepositoryRows } from "../../test/workspace-links-fixture.js"
import { workspaceRoutes } from "./workspaces.js"

async function workflowNames(orgId: string, workspaceId: string) {
  const result = await getSystemDb().execute(sql`
    select workflow_name
    from openworkflow.workflow_runs
    where input->>'orgId' = ${orgId}
      and (
        input->>'workspaceId' = ${workspaceId}
        or workflow_name = 'workspace-tip-check'
      )
  `)
  return (result.rows as Array<{ workflow_name: string }>).map(
    (row) => row.workflow_name,
  )
}

it(
  "serves Workspace HTTP list, detail, touch, retry, and delete from real rows",
  { timeout: 45_000 },
  async () => {
    await withNativeHydrationFixture({ github: true }, async (f) => {
      await f.handle.cancel()
      const app = workspaceHttpApp(f.org, workspaceRoutes)

      const listed = await app.request("/workspaces")
      expect(listed.status).toBe(200)
      const listedBody = await listed.json()
      expect(listedBody.lastUsedWorkspaceId).toBeNull()
      expect(listedBody.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: f.workspaceId,
            slug: "knowledge",
          }),
        ]),
      )
      // The upgrades API owns the upgrade state (ADR-053). The Workspace
      // shape has no second, different answer.
      for (const item of listedBody.items)
        expect(item).not.toHaveProperty("upgradeNeeded")

      const missing = await app.request("/workspaces/missing")
      expect(missing.status).toBe(404)

      await withOrgDbContext(f.org.id, (db) =>
        insertLinkedRepositoryRows(db, {
          id: `wlr_${f.id}`,
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          gitUrl: "https://github.com/acme/app",
        }),
      )
      await withOrgDbContext(f.org.id, (db) =>
        db
          .update(workspaces)
          .set({
            hydrateStatus: "failed",
            hydrateError: "getLogger: no logger in context.",
            writeStatus: "read_only",
          })
          .where(eq(workspaces.id, f.workspaceId)),
      )
      const beforeTip = (await workflowNames(f.org.id, f.workspaceId)).filter(
        (name) => name === "workspace-tip-check",
      ).length
      const detail = await app.request("/workspaces/knowledge")
      expect(detail.status).toBe(200)
      expect(await detail.json()).toMatchObject({
        slug: "knowledge",
        hydrateStatus: "failed",
        hydrateError: "getLogger: no logger in context.",
        linkedRepositories: [
          expect.objectContaining({ gitUrl: "https://github.com/acme/app" }),
        ],
      })
      await expect
        .poll(
          async () =>
            (await workflowNames(f.org.id, f.workspaceId)).filter(
              (name) => name === "workspace-tip-check",
            ).length,
          { timeout: 5_000 },
        )
        .toBeGreaterThan(beforeTip)

      const touched = await app.request("/workspaces/knowledge/touch", {
        method: "POST",
      })
      expect(touched.status).toBe(204)
      const afterTouch = await app.request("/workspaces")
      expect((await afterTouch.json()).lastUsedWorkspaceId).toBe(f.workspaceId)

      const retried = await app.request("/workspaces/knowledge/retry-prepare", {
        method: "POST",
      })
      expect(retried.status).toBe(200)
      expect(await retried.json()).toMatchObject({
        hydrateStatus: "pending",
        hydrateError: null,
      })
      await expect
        .poll(
          async () =>
            (await workflowNames(f.org.id, f.workspaceId)).includes(
              "workspace-hydrate",
            ),
          { timeout: 5_000 },
        )
        .toBe(true)

      const confirmMismatch = await app.request("/workspaces/knowledge", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmName: "wrong" }),
      })
      expect(confirmMismatch.status).toBe(400)
      expect(await confirmMismatch.json()).toEqual({
        error: "Type the Workspace display name to confirm delete",
      })

      const deleteMissing = await app.request("/workspaces/missing", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmName: "Docs" }),
      })
      expect(deleteMissing.status).toBe(404)

      await withOrgIdContext(f.org, () =>
        persistSandboxInstance({
          id: `job_${f.id}`,
          kind: "job",
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          provider: "unknown",
          providerSandboxId: "sbx_live",
          state: "live",
          lastHeartbeatAt: new Date(),
        }),
      )
      const leftover = await app.request("/workspaces/knowledge", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmName: "Hydration contract" }),
      })
      expect([409, 500]).toContain(leftover.status)
      expect(leftover.status).not.toBe(204)
      expect(
        await withOrgIdContext(f.org, () => getWorkspaceById(f.workspaceId)),
      ).toMatchObject({ id: f.workspaceId })
    })
  },
)

it(
  "tries the index of a lost-access repository again when the user opens the Workspace, not when the UI polls it",
  { timeout: 45_000 },
  async () => {
    await withNativeHydrationFixture({ github: true }, async (f) => {
      await f.handle.cancel()
      const app = workspaceHttpApp(f.org, workspaceRoutes)
      const repositoryId = `repo_lost_${f.id}`
      const sha = "c0ffee0000000000000000000000000000000002"
      await withOrgDbContext(f.org.id, async (db) => {
        await db.insert(repositories).values({
          id: repositoryId,
          orgId: f.org.id,
          name: "lost-access",
          gitUrl: "https://github.com/acme/lost-access.git",
          githubConnectionId: f.connectionId,
          indexReady: true,
          indexingStatus: "failed",
          indexingError: GIT_REMOTE_ACCESS_MESSAGES.denied,
          lastIngestedHash: sha,
        })
        await insertLinkedRepositoryRows(db, {
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          gitUrl: "https://github.com/acme/lost-access",
        })
      })
      const queued = async () => {
        const { rows } = await getSystemDb().execute<{ input: unknown }>(sql`
          select input from openworkflow.workflow_runs
          where workflow_name = 'repository-index'
            and input->>'repositoryId' = ${repositoryId}
        `)
        return rows.map((row) => row.input)
      }

      // The UI polls the detail route while a hydrate runs: no retry. The
      // reads are in an earlier minute, so a retry of theirs would have a
      // key of its own.
      const opened = Date.now()
      const now = vi.spyOn(Date, "now").mockReturnValue(opened - 120_000)
      try {
        for (let i = 0; i < 3; i++) {
          const detail = await app.request("/workspaces/knowledge")
          expect(detail.status).toBe(200)
        }
        // The user opens the Workspace two times in one minute: one retry.
        now.mockReturnValue(opened)
        for (let i = 0; i < 2; i++) {
          const touched = await app.request("/workspaces/knowledge/touch", {
            method: "POST",
          })
          expect(touched.status).toBe(204)
        }
      } finally {
        now.mockRestore()
      }
      await expect.poll(queued, { timeout: 5_000 }).toEqual([
        {
          orgId: f.org.id,
          repositoryId,
          targetHash: sha,
          ingestionV2: true,
          rebuild: true,
        },
      ])
    })
  },
)

async function tipCheckKeys(orgId: string) {
  const result = await getSystemDb().execute(sql`
    select idempotency_key
    from openworkflow.workflow_runs
    where input->>'orgId' = ${orgId}
      and workflow_name = 'workspace-tip-check'
    order by created_at
  `)
  return (result.rows as Array<{ idempotency_key: string | null }>).map(
    (row) => row.idempotency_key,
  )
}

it(
  "re-checks write access once a minute when Workspace detail is read with an unknown write status",
  { timeout: 45_000 },
  async () => {
    await withNativeHydrationFixture({ github: true }, async (f) => {
      await f.handle.cancel()
      const app = workspaceHttpApp(f.org, workspaceRoutes)
      await withOrgDbContext(f.org.id, (db) =>
        db
          .update(workspaces)
          .set({ writeStatus: "unknown" })
          .where(eq(workspaces.id, f.workspaceId)),
      )
      const before = await tipCheckKeys(f.org.id)
      // Pin the clock so the three reads share one minute. The route makes
      // the key before it returns, so the pin covers each key.
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.now())
      const minute = Math.floor(Date.now() / 60_000)
      try {
        for (let i = 0; i < 3; i++) {
          const detail = await app.request("/workspaces/knowledge")
          expect(detail.status).toBe(200)
          expect(await detail.json()).toMatchObject({ writeStatus: "unknown" })
        }
      } finally {
        now.mockRestore()
      }

      // Each enqueue uses the same key, so the queue keeps one run for it.
      await expect
        .poll(async () => (await tipCheckKeys(f.org.id)).slice(before.length), {
          timeout: 5_000,
        })
        .toEqual([`tip-check-on-demand:${f.org.id}:${minute}`])
    })
  },
)

it(
  "queues one idempotent re-check per minute on Workspace detail reads with a read_only write status",
  { timeout: 45_000 },
  async () => {
    await withNativeHydrationFixture({ github: true }, async (f) => {
      await f.handle.cancel()
      const app = workspaceHttpApp(f.org, workspaceRoutes)
      await withOrgDbContext(f.org.id, (db) =>
        db
          .update(workspaces)
          .set({ writeStatus: "read_only" })
          .where(eq(workspaces.id, f.workspaceId)),
      )
      const before = await tipCheckKeys(f.org.id)
      // Pin the clock so both reads share one minute.
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.now())
      const minute = Math.floor(Date.now() / 60_000)
      try {
        for (let i = 0; i < 2; i++) {
          const detail = await app.request("/workspaces/knowledge")
          expect(detail.status).toBe(200)
        }
      } finally {
        now.mockRestore()
      }

      await expect
        .poll(async () => (await tipCheckKeys(f.org.id)).slice(before.length), {
          timeout: 5_000,
        })
        .toEqual([`tip-check-on-demand:${f.org.id}:${minute}`])
    })
  },
)

it(
  "queues a new re-check with a new key when a read_only Workspace is read in the next minute",
  { timeout: 45_000 },
  async () => {
    await withNativeHydrationFixture({ github: true }, async (f) => {
      await f.handle.cancel()
      const app = workspaceHttpApp(f.org, workspaceRoutes)
      await withOrgDbContext(f.org.id, (db) =>
        db
          .update(workspaces)
          .set({ writeStatus: "read_only" })
          .where(eq(workspaces.id, f.workspaceId)),
      )
      const before = await tipCheckKeys(f.org.id)
      const start = Math.floor(Date.now() / 60_000) * 60_000
      const now = vi.spyOn(Date, "now")
      try {
        for (const at of [start, start + 60_000]) {
          now.mockReturnValue(at)
          expect((await app.request("/workspaces/knowledge")).status).toBe(200)
        }
      } finally {
        now.mockRestore()
      }

      const minute = start / 60_000
      await expect
        .poll(async () => (await tipCheckKeys(f.org.id)).slice(before.length), {
          timeout: 5_000,
        })
        .toEqual([
          `tip-check-on-demand:${f.org.id}:${minute}`,
          `tip-check-on-demand:${f.org.id}:${minute + 1}`,
        ])
    })
  },
)

it(
  "queues the on-demand re-check when Workspace detail is read with a pr_open upgrade row, and not with an awaiting_operator row",
  { timeout: 45_000 },
  async () => {
    await withNativeHydrationFixture({ github: true }, async (f) => {
      await f.handle.cancel()
      const app = workspaceHttpApp(f.org, workspaceRoutes)
      await withOrgDbContext(f.org.id, (db) =>
        db
          .update(workspaces)
          .set({ writeStatus: "writable" })
          .where(eq(workspaces.id, f.workspaceId)),
      )
      const upgrade = { key: "format-3", fromFormat: 2, targetFormat: 3 }
      await withOrgIdContext(f.org, () =>
        insertWorkspaceUpgradeRow({
          workspaceId: f.workspaceId,
          generation: 3,
          status: "awaiting_operator",
          upgrade,
        }),
      )
      const backend = await BackendPostgres.connect(f.databaseUrl, {
        namespaceId: openWorkflowNamespaceId(),
        runMigrations: false,
      })
      const tipChecks = async () =>
        (await backend.listWorkflowRuns({ limit: 100 })).data
          .filter(
            (run) =>
              run.workflowName === "workspace-tip-check" &&
              (run.input as { orgId?: string })?.orgId === f.org.id,
          )
          .map((run) => run.idempotencyKey)
      // Pin the date, so that the key does not depend on the wall clock.
      const minute = 30_000_000
      vi.useFakeTimers({ toFake: ["Date"] })
      try {
        // A writable Workspace with an upgrade that waits for an operator
        // needs no probe.
        vi.setSystemTime(minute * 60_000)
        expect((await app.request("/workspaces/knowledge")).status).toBe(200)

        // The merge may have happened without a webhook. A visit probes.
        await withOrgIdContext(f.org, () =>
          transitionWorkspaceUpgradeRow({
            workspaceId: f.workspaceId,
            key: upgrade.key,
            from: ["awaiting_operator"],
            to: "pr_open",
          }),
        )
        vi.setSystemTime((minute + 1) * 60_000)
        expect((await app.request("/workspaces/knowledge")).status).toBe(200)
      } finally {
        vi.useRealTimers()
      }

      try {
        await expect
          .poll(async () => (await tipChecks()).length, { timeout: 5_000 })
          .toBeGreaterThan(0)
        expect(await tipChecks()).toEqual([
          `tip-check-on-demand:${f.org.id}:${minute + 1}`,
        ])
      } finally {
        await backend.stop()
      }
    })
  },
)

it(
  "refuses the check-again route for a caller that is not an org admin, and queues no tip check",
  { timeout: 45_000 },
  async () => {
    await withNativeHydrationFixture({ github: true }, async (f) => {
      await f.handle.cancel()
      const app = workspaceHttpApp(f.org, workspaceRoutes)
      const before = (await workflowNames(f.org.id, f.workspaceId)).filter(
        (name) => name === "workspace-tip-check",
      ).length
      // The test session has no org member role, so the admin gate refuses it.
      const res = await app.request("/workspaces/knowledge/upgrades/check", {
        method: "POST",
      })
      expect(res.status).toBe(403)
      expect(
        (await workflowNames(f.org.id, f.workspaceId)).filter(
          (name) => name === "workspace-tip-check",
        ).length,
      ).toBe(before)
    })
  },
)

it(
  "reports the graph of a legacy projection ready only when the knowledge plane serves the Workspace",
  { timeout: 45_000 },
  async () => {
    await withNativeHydrationFixture({}, async (f) => {
      await f.handle.cancel()
      const app = workspaceHttpApp(f.org, workspaceRoutes)
      const phases = async () =>
        (
          (await (await app.request("/workspaces/knowledge")).json()) as {
            hydratePhases?: { graph: unknown }
          }
        ).hydratePhases?.graph
      const legacy = {
        activeRevision: null,
        activeProjectionSha: "a".repeat(40),
        activeProjectionUrl: "https://github.com/acme/knowledge",
      }
      await withOrgDbContext(f.org.id, (db) =>
        db
          .update(workspaces)
          .set({ ...legacy, hydrateStatus: "ready" })
          .where(eq(workspaces.id, f.workspaceId)),
      )
      expect(await phases()).toEqual({ kind: "pending" })
      // A knowledge run applied a commit of the default branch in full.
      await withOrgDbContext(f.org.id, (db) =>
        db.insert(knowledgeBranchHeads).values({
          workspaceId: f.workspaceId,
          organizationId: f.org.id,
          branch: "main",
          lastSha: legacy.activeProjectionSha,
          treeVersion: 1,
          runStatus: "completed",
          defaultAt: new Date(),
        }),
      )
      expect(await phases()).toEqual({ kind: "ready" })
      await withOrgDbContext(f.org.id, (db) =>
        db
          .update(workspaces)
          .set({ ...legacy, hydrateStatus: "failed", hydrateError: "boom" })
          .where(eq(workspaces.id, f.workspaceId)),
      )
      expect(await phases()).toEqual({ kind: "ready" })
    })
  },
)

it(
  "resolves a failed write-access check, then a retry checks again until GitHub answers",
  { timeout: 90_000 },
  async () => {
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable" },
      async (f) => {
        await f.publish()
        const app = workspaceHttpApp(f.org, workspaceRoutes)
        const writeState = async () => {
          const detail = await app.request("/workspaces/knowledge")
          expect(detail.status).toBe(200)
          const body = (await detail.json()) as {
            writeStatus: string
            readOnlyReason: string | null
          }
          return {
            writeStatus: body.writeStatus,
            readOnlyReason: body.readOnlyReason,
          }
        }
        const runTipCheck = async () => {
          const handle = await f.runner.runWorkflow(workspaceTipCheck.spec, {
            orgId: f.org.id,
          })
          await handle.result({ timeoutMs: 30_000 })
        }

        f.server.use(
          http.get("https://api.github.com/repos/fixture/:repo", () =>
            HttpResponse.json(
              { message: "API rate limit exceeded for installation ID 1." },
              { status: 403, headers: { "x-ratelimit-remaining": "0" } },
            ),
          ),
        )
        await runTipCheck()
        expect(await writeState()).toEqual({
          writeStatus: "unknown",
          readOnlyReason: WRITE_STATUS_REASONS.checkFailed,
        })

        f.server.resetHandlers()
        const before = await tipCheckKeys(f.org.id)
        const retried = await app.request(
          "/workspaces/knowledge/check-write-access",
          { method: "POST" },
        )
        expect(retried.status).toBe(200)
        expect(await retried.json()).toMatchObject({
          writeStatus: "unknown",
          readOnlyReason: null,
        })
        expect(
          (await tipCheckKeys(f.org.id)).slice(before.length),
        ).toContainEqual(expect.stringMatching(/^tip-check-requested:/))

        await runTipCheck()
        expect(await writeState()).toEqual({
          writeStatus: "writable",
          readOnlyReason: null,
        })
      },
    )
  },
)

it(
  "a read of a failed check queues a new one, and Check again in the same minute queues its own",
  { timeout: 45_000 },
  async () => {
    await withNativeHydrationFixture({ github: true }, async (f) => {
      await f.handle.cancel()
      const app = workspaceHttpApp(f.org, workspaceRoutes)
      const failed = async () =>
        withOrgDbContext(f.org.id, (db) =>
          db
            .update(workspaces)
            .set({
              writeStatus: "unknown",
              readOnlyReason: WRITE_STATUS_REASONS.checkFailed,
            })
            .where(eq(workspaces.id, f.workspaceId)),
        )
      const endRuns = () =>
        getSystemDb().execute(sql`
          update openworkflow.workflow_runs
          set status = 'completed'
          where input->>'orgId' = ${f.org.id}
            and workflow_name = 'workspace-tip-check'
        `)
      const checkAgain = async () =>
        (
          await app.request("/workspaces/knowledge/check-write-access", {
            method: "POST",
          })
        ).json()
      await failed()
      const before = await tipCheckKeys(f.org.id)
      const newKeys = async () =>
        (await tipCheckKeys(f.org.id)).slice(before.length)
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.now())
      const minute = Math.floor(Date.now() / 60_000)
      const onRead = `tip-check-on-demand:${f.org.id}:${minute}`
      const onRequest = (at: number, turn: number) =>
        `tip-check-requested:${f.org.id}:${at}:${turn}`
      try {
        for (let i = 0; i < 2; i++) {
          const detail = await app.request("/workspaces/knowledge")
          expect(await detail.json()).toMatchObject({
            readOnlyReason: WRITE_STATUS_REASONS.checkFailed,
            writeAccessFix: "check_again",
          })
        }
        await expect.poll(newKeys).toEqual([onRead])

        // The run of the page load ended, and its result did not help.
        await endRuns()
        expect(await checkAgain()).toMatchObject({
          readOnlyReason: null,
          writeAccessFix: null,
        })
        // A check that did not start yet also serves the next click.
        await checkAgain()
        expect(await newKeys()).toEqual([onRead, onRequest(minute, 0)])

        // A check that ended before a click did not see a change on GitHub
        // after it. So a new one starts at once, up to 3 in a minute, and the
        // next minute gets one more.
        for (let click = 0; click < 3; click++) {
          await endRuns()
          await failed()
          expect(await checkAgain()).toMatchObject({
            readOnlyReason: null,
            writeAccessFix: null,
          })
        }
        expect(await newKeys()).toEqual([
          onRead,
          onRequest(minute, 0),
          onRequest(minute, 1),
          onRequest(minute, 2),
          onRequest(minute + 1, 0),
        ])
      } finally {
        now.mockRestore()
      }
    })
  },
)

it(
  "Check again during a GitHub outage shows the check, then the known cause again",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable" },
      async (f) => {
        await f.publish()
        const app = workspaceHttpApp(f.org, workspaceRoutes)
        await withOrgDbContext(f.org.id, (db) =>
          db
            .update(workspaces)
            .set({
              writeStatus: "read_only",
              readOnlyReason: WRITE_STATUS_REASONS.notInInstallation,
            })
            .where(eq(workspaces.id, f.workspaceId)),
        )
        const detail = async () =>
          (await app.request("/workspaces/knowledge")).json()
        const known = {
          writeStatus: "read_only",
          readOnlyReason: WRITE_STATUS_REASONS.notInInstallation,
          writeAccessFix: "github_access",
        }
        const checking = {
          writeStatus: "unknown",
          readOnlyReason: null,
          writeAccessFix: null,
        }
        expect(await detail()).toMatchObject(known)

        // Two clicks in one minute start one run, and both show the check.
        for (let i = 0; i < 2; i++) {
          const checked = await app.request(
            "/workspaces/knowledge/check-write-access",
            { method: "POST" },
          )
          expect(await checked.json()).toMatchObject(checking)
        }
        expect(await detail()).toMatchObject(checking)

        f.server.use(
          http.get("https://api.github.com/repos/fixture/:repo", () =>
            HttpResponse.json({ message: "Server Error" }, { status: 502 }),
          ),
        )
        const handle = await f.runner.runWorkflow(workspaceTipCheck.spec, {
          orgId: f.org.id,
        })
        await handle.result({ timeoutMs: 30_000 })
        // The fixture worker does not run the queued check, so end it here.
        await getSystemDb().execute(sql`
          update openworkflow.workflow_runs
          set status = 'completed'
          where input->>'orgId' = ${f.org.id}
            and workflow_name = 'workspace-tip-check'
        `)
        expect(await detail()).toMatchObject(known)
      },
    )
  },
)

it(
  "Check again after an access change on GitHub shows the check, and leaves other read-only causes",
  { timeout: 45_000 },
  async () => {
    await withNativeHydrationFixture({ github: true }, async (f) => {
      await f.handle.cancel()
      const app = workspaceHttpApp(f.org, workspaceRoutes)
      const checkAgain = async (readOnlyReason: string) => {
        // No worker serves this queue, so remove the check of the last cause.
        await getSystemDb().execute(sql`
          delete from openworkflow.workflow_runs
          where input->>'orgId' = ${f.org.id}
            and workflow_name = 'workspace-tip-check'
        `)
        await withOrgDbContext(f.org.id, (db) =>
          db
            .update(workspaces)
            .set({ writeStatus: "read_only", readOnlyReason })
            .where(eq(workspaces.id, f.workspaceId)),
        )
        const detail = await app.request("/workspaces/knowledge")
        const { writeAccessFix } = (await detail.json()) as {
          writeAccessFix: string | null
        }
        const checked = await app.request(
          "/workspaces/knowledge/check-write-access",
          { method: "POST" },
        )
        const { writeStatus } = (await checked.json()) as {
          writeStatus: string
        }
        return { writeAccessFix, writeStatus }
      }
      expect(await checkAgain(WRITE_STATUS_REASONS.notInInstallation)).toEqual({
        writeAccessFix: "github_access",
        writeStatus: "unknown",
      })
      expect(
        await checkAgain(WRITE_STATUS_REASONS.contentsWriteDenied),
      ).toEqual({ writeAccessFix: "github_access", writeStatus: "unknown" })
      expect(await checkAgain(WRITE_STATUS_REASONS.nonGithubHost)).toEqual({
        writeAccessFix: "select_repository",
        writeStatus: "read_only",
      })
    })
  },
)
