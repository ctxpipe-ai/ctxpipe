import { afterEach, expect, it, vi } from "vitest"

import { parseEnv } from "../../config/env.js"
import {
  bindMicrosoftTeam,
  deleteMicrosoftConnection,
  saveMicrosoftConnection,
} from "../../models/microsoft-connector.js"
import { replaceWorkspaceSourceRows } from "../../models/workspace-sources.js"
import { withNativeHydrationFixture } from "../../test/native-hydration-fixture.js"
import {
  fakeTeams,
  MENTION,
  PLANS,
  ROOT,
  SERVICE_URL,
  SHOP_TEAM,
  SHOP_THREAD_ID,
  TEAMS_ENV,
  TENANT,
} from "../../test/teams.js"
import { openWorkflowNamespaceId } from "../namespace.js"
import { teamsMentionAgent } from "./teams-mention-agent.js"
import { workspaceConnectorMirror } from "./workspace-connector-mirror.js"

afterEach(() => vi.unstubAllEnvs())

const CONVERSATION = `${PLANS};messageid=${ROOT}`
const THREAD = `teams/${SHOP_TEAM}/channels/shopPlans/threads/2026-12-01-${ROOT}/thread.md`

it.each([
  "captured",
  "status_deleted",
  "retried",
  "dropped",
  "needs_thread",
  "no_source",
  "removed",
  "bot_removed",
] as const)(
  "handles a Teams mention (%s) through durable steps that hold no message text",
  { timeout: 60_000 },
  async (mode) => {
    for (const [name, value] of Object.entries(TEAMS_ENV))
      vi.stubEnv(name, value)
    const fake = await fakeTeams()
    await withNativeHydrationFixture(
      {
        // A source write is admitted on the production namespace.
        namespaceId: openWorkflowNamespaceId(),
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        files: [{ path: "knowledge/owner.md", body: "# Owner text\n" }],
      },
      async (f) => {
        f.server.use(...fake.handlers)
        await f.runner.cancelWorkflowRun(f.handle.workflowRun.id)
        const account = { tenantId: TENANT, accountId: `person_${f.id}` }
        const saved = await saveMicrosoftConnection({
          type: "teams",
          orgId: f.org.id,
          env: parseEnv(process.env),
          account: { ...account, name: "Robin Lee" },
          tokens: {
            accessToken: "secret-access-1",
            refreshToken: "secret-refresh-1",
            accessTokenExpiresAt: new Date(
              Date.now() + 3_600_000,
            ).toISOString(),
          },
        })
        if (!saved.ok) throw new Error(saved.reason)
        const { connectionId } = saved
        const key = { orgId: f.org.id, connectionId }
        const remove = () =>
          deleteMicrosoftConnection({ type: "teams", ...key })
        try {
          expect(
            await bindMicrosoftTeam(
              key,
              { id: SHOP_TEAM, threadId: SHOP_THREAD_ID, name: "Web Shop" },
              account,
            ),
          ).toBe("bound")
          if (mode !== "no_source")
            await replaceWorkspaceSourceRows({
              orgId: f.org.id,
              workspaceId: f.workspaceId,
              // "dropped": the sources of the Workspace changed after the read.
              revision: mode === "dropped" ? "0".repeat(40) : f.sha,
              rows: [
                {
                  sourceKey: "sources/teams/shop.md",
                  provider: "teams",
                  connectionId,
                  scope: {
                    teams: [
                      {
                        id: SHOP_TEAM,
                        name: "Web Shop",
                        channels: [{ id: PLANS, name: "Plans" }],
                      },
                    ],
                  },
                  status: "ok",
                  statusDetail: null,
                },
              ],
            })
          if (mode === "removed") await remove()
          if (mode === "status_deleted")
            fake.state.failures = [{ match: /^PUT bot/, status: 404 }]
          if (mode === "retried") {
            // The first answer of Microsoft is not a message.
            const good = fake.state.root
            let reads = 0
            Object.defineProperty(fake.state, "root", {
              get: () => (++reads <= 2 ? { id: "bad" } : good),
            })
          }
          if (mode === "bot_removed") {
            fake.state.appTenants.clear()
            fake.state.failures = [
              { match: /^POST bot/, status: 403, times: 9 },
            ]
          }

          f.runner.implementWorkflow(
            teamsMentionAgent.spec,
            teamsMentionAgent.fn,
          )
          f.runner.implementWorkflow(
            workspaceConnectorMirror.spec,
            workspaceConnectorMirror.fn,
          )
          const worker = f.runner.newWorker({ concurrency: 1 })
          const handle = await f.runner.runWorkflow(teamsMentionAgent.spec, {
            ...key,
            serviceUrl: SERVICE_URL,
            teamId: SHOP_TEAM,
            channelId: PLANS,
            rootId: ROOT,
            mentionId: mode === "needs_thread" ? ROOT : MENTION,
          })
          const isCaptured = ["captured", "status_deleted", "retried"].includes(
            mode,
          )
          const main = (...args: string[]) =>
            f.git("--git-dir", f.remote, ...args)
          let result: unknown
          try {
            await worker.start()
            const ended = handle.result({ timeoutMs: 35_000 })
            if (mode === "dropped") {
              await expect(ended).rejects.toThrow()
              // Only the last try gives an answer.
              expect(fake.state.writes).toEqual([
                `POST ${CONVERSATION}: ctxpipe agent working…`,
                `PUT ${CONVERSATION}: Capture failed. Mention me again.`,
              ])
              return
            }
            result = await ended
            // The write job makes the commit after the answer.
            if (isCaptured)
              await expect
                .poll(() => main("ls-tree", "-r", "--name-only", "main"), {
                  timeout: 20_000,
                })
                .toBe(`knowledge/owner.md\n${THREAD}`)
          } finally {
            await worker.stop()
          }

          if (isCaptured) {
            const link =
              /^\[[^\]]+\]\(https?:\/\/[^)]+\?pane=file%3Ateams%252F[^)]+thread\.md\)/
            expect(result).toMatchObject({
              kind: "captured",
              threadPath: THREAD,
              workspaces: [f.workspaceId],
            })
            const text = main("show", `main:${THREAD}`)
            expect(text).toContain("We keep Postgres.")
            expect(text).not.toContain("agent working")
            const [first, last, ...others] = fake.state.writes
            expect(others).toEqual([])
            expect(first).toBe(`POST ${CONVERSATION}: ctxpipe agent working…`)
            const answer = `${mode === "status_deleted" ? "POST" : "PUT"} ${CONVERSATION}: Thread captured into `
            expect(last?.startsWith(answer)).toBe(true)
            expect(last?.slice(answer.length)).toMatch(link)
          } else {
            expect(main("rev-parse", "main")).toBe(f.sha)
            expect(result).toEqual(
              {
                no_source: { kind: "failed", errorCode: "no_source" },
                needs_thread: { kind: "failed", errorCode: "needs_thread" },
                removed: { kind: "removed" },
                bot_removed: { kind: "failed", errorCode: "app_not_allowed" },
              }[mode as string],
            )
            expect(fake.state.writes).toEqual(
              mode === "no_source"
                ? [
                    expect.stringContaining(
                      "Nothing captured: no Workspace has this channel.",
                    ),
                  ]
                : mode === "needs_thread"
                  ? [
                      expect.stringContaining(
                        "Capture only works in the replies",
                      ),
                    ]
                  : [],
            )
          }
          // No text, no name of a person and no token is in the job table.
          const steps = (
            await f.backend.listStepAttempts({
              workflowRunId: handle.workflowRun.id,
            })
          ).data
          expect(steps.length).toBeGreaterThan(0)
          expect(
            JSON.stringify([
              steps,
              await f.backend.getWorkflowRun({
                workflowRunId: handle.workflowRun.id,
              }),
            ]),
          ).not.toMatch(/We keep Postgres|Sam Park|Robin Lee|secret-/)
        } finally {
          await remove()
        }
      },
    )
  },
)
