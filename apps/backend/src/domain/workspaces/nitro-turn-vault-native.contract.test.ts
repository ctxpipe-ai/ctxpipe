import { describe, expect, it } from "vitest"

import { withAgentVault } from "../../test/agent-vault-fixture.js"
import { openRunVault, writeProxyCaCommand } from "./agent-vault.js"
import { workspaceChatDockerImage } from "./chat-runtime.js"
import { nitroTurnVault } from "./docker-run-vault.js"
import { bearerUrlRule } from "./sandbox-credential-rules.js"

const image = workspaceChatDockerImage()

describe("the session vault of a nitro task across turns", () => {
  it(
    "refuses in turn 2 a host that turn 1 allowed, and keeps the channel rule",
    { timeout: 240_000 },
    async () => {
      await withAgentVault({ image, closed: true }, async (fixture) => {
        const base = `http://${fixture.upstream}:8080`
        const sessionId = crypto.randomUUID()
        // As `nitroChannel.open` makes it: the session vault, with no rule
        // but the channel, and deny for each other host.
        const session = await openRunVault({
          access: fixture.access,
          runKey: sessionId,
          ttlSeconds: 600,
          rules: [
            bearerUrlRule(
              "sandbox-channel",
              `${base}/echo/channel`,
              "channel-token",
            ),
          ],
          unmatchedHosts: "deny",
        })
        const turn = () =>
          nitroTurnVault({
            access: fixture.access,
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
${code("/echo/second")}
echo
echo "== channel"
curl -sS -m 20 ${base}/echo/channel`,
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
          expect(during.second).toBe("403")
          await first.close()

          const second = turn()
          await second.bind(sessionId)
          await second.addRules([
            bearerUrlRule("tool-bridge", `${base}/echo/second`, "second"),
          ])
          const after = sections((await probe()).stdout)
          // The rule of turn 1 is gone; the rule of turn 2 works.
          expect(after.first).toBe("403")
          expect(after.second).toBe("200")
          // The channel rule stayed, with its credential.
          expect(JSON.parse(after.channel ?? "{}").headers?.authorization).toBe(
            "Bearer channel-token",
          )
          await second.close()
          const ended = sections((await probe()).stdout)
          expect(ended.second).toBe("403")
          expect(JSON.parse(ended.channel ?? "{}").headers?.authorization).toBe(
            "Bearer channel-token",
          )
        } finally {
          await session.close()
        }
      })
    },
  )
})
