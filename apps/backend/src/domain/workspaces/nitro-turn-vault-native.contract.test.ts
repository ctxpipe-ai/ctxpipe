import { describe, expect, it } from "vitest"

import { withAgentVault } from "../../test/agent-vault-fixture.js"
import { openRunVault, writeProxyCaCommand } from "./agent-vault.js"
import { workspaceChatDockerImage } from "./chat-runtime.js"
import { nitroTurnVault } from "./docker-run-vault.js"
import { bearerUrlRule } from "./sandbox-credential-rules.js"

const image = workspaceChatDockerImage()

describe("the session vault of a nitro task across turns", () => {
  it.each([
    { selfHost: false, unnamed: "403" },
    { selfHost: true, unnamed: "200" },
  ])(
    "holds no rule and forwards no host after a turn; during a turn, a path that no rule names gives $unnamed with selfHost=$selfHost",
    { timeout: 240_000 },
    async ({ selfHost, unnamed }) => {
      await withAgentVault({ image, closed: true }, async (fixture) => {
        const base = `http://${fixture.upstream}:8080`
        const sessionId = crypto.randomUUID()
        // As `openSession` makes it: the session vault, with no rule, and
        // deny for each host.
        const session = await openRunVault({
          access: fixture.access,
          runKey: sessionId,
          rules: [],
          unmatchedHosts: "deny",
        })
        const turn = () =>
          nitroTurnVault({
            access: {
              ...fixture.access,
              hosted: {
                selfHost,
                isCallbackHost: (host) => host === fixture.upstream,
                lookup: async () => ["93.184.215.14"],
              },
            },
            endSession: () => Promise.reject(new Error("not used")),
            orgId: "org_test",
            conversationId: sessionId,
            label: `clone:${crypto.randomUUID()}`,
            // No GitHub connection: no turn here mints a token.
            revision: {
              workspaceId: "wks_test",
              generation: 1,
              remote: {
                url: "https://example.com/repo.git",
                connectionId: null,
              },
              defaultBranch: "main",
              sha: "0".repeat(40),
              access: "read",
            },
          })
        const code = (path: string) =>
          `curl -sS -m 20 -o /dev/null -w "%{http_code}" ${base}${path} 2>/dev/null || true`
        const probe = () =>
          fixture.sandbox(
            session.env,
            `${writeProxyCaCommand(session.caPem)}
echo "== first"
${code("/echo/first")}
echo
echo "== second"
${code("/echo/second")}`,
          )
        const sections = (stdout: string) =>
          Object.fromEntries(
            stdout
              .split("== ")
              .filter(Boolean)
              .map((section) => {
                const [name, ...rest] = section.split("\n")
                return [name, rest.join("\n").trim()]
              }),
          )
        try {
          const first = turn()
          await first.bind(sessionId)
          await first.addRules([
            bearerUrlRule("model-proxy-chat", `${base}/echo/first`, "first"),
          ])
          const during = sections((await probe()).stdout)
          expect(during.first).toBe("200")
          expect(during.second).toBe(unnamed)
          await first.close()
          const between = sections((await probe()).stdout)
          expect(between).toMatchObject({ first: "403", second: "403" })

          const second = turn()
          await second.bind(sessionId)
          await second.addRules([
            bearerUrlRule("tool-bridge", `${base}/echo/second`, "second"),
          ])
          const after = sections((await probe()).stdout)
          // The rule of turn 1 is gone; the rule of turn 2 works.
          expect(after.first).toBe(unnamed)
          expect(after.second).toBe("200")
          await second.close()
          const ended = sections((await probe()).stdout)
          expect(ended.second).toBe("403")
        } finally {
          await session.close()
        }
      })
    },
  )
})
