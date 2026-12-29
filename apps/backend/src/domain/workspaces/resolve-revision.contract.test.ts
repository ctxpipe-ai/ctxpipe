import { eq } from "drizzle-orm"
import { expect, it } from "vitest"

import { withOrgIdContext } from "../../auth/withAuth.js"
import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { GIT_REMOTE_ACCESS_MESSAGES } from "../../services/git/clone-tree.js"
import { startGitHttpServer } from "../../test/git-http-server.js"
import { withNativeHydrationFixture } from "../../test/native-hydration-fixture.js"
import { resolveWorkspaceReadRevision } from "./resolve-revision.js"

it.each([
  { name: "an ordinary check", refresh: true, lostAccess: false },
  {
    name: "a load of the files after a loss",
    refresh: false,
    lostAccess: true,
  },
])(
  "$name replaces a cached token that GitHub revoked, and later reads use the new one",
  { timeout: 45_000 },
  async ({ refresh, lostAccess }) => {
    await withNativeHydrationFixture({ github: true }, async (f) => {
      await f.handle.cancel()
      // GitHub refuses each read until ctxpipe has more than `revoked` tokens.
      let revoked = 0
      const github = await startGitHttpServer(
        f.directory,
        (_request, response) => {
          if (f.tokenRequests.length > revoked) return false
          response.writeHead(403).end()
          return true
        },
      )
      const config = ["config", "--file", process.env.GIT_CONFIG_GLOBAL ?? ""]
      f.git(...config, "--remove-section", `url.${f.remote}`)
      f.git(
        ...config,
        `url.http://127.0.0.1:${github.port}/remote.git.insteadOf`,
        f.workspaceUrl,
      )
      const tokensOfRead = async (input: { refresh: boolean }) => {
        const before = f.tokenRequests.length
        const resolved = await withOrgIdContext(f.org, () =>
          resolveWorkspaceReadRevision({
            orgId: f.org.id,
            workspaceId: f.workspaceId,
            env: parseEnv(process.env),
            ...input,
          }),
        )
        expect(resolved?.revision.sha).toBe(f.sha)
        expect(resolved?.token).toBeTruthy()
        return f.tokenRequests.length - before
      }
      try {
        await tokensOfRead({ refresh: true })
        expect(await tokensOfRead({ refresh: true })).toBe(0)

        revoked = f.tokenRequests.length
        if (lostAccess)
          await withOrgDbContext(f.org.id, (db) =>
            db
              .update(workspaces)
              .set({
                hydrateStatus: "failed",
                hydrateError: GIT_REMOTE_ACCESS_MESSAGES.denied,
              })
              .where(eq(workspaces.id, f.workspaceId)),
          )
        expect(await tokensOfRead({ refresh })).toBe(1)
        expect(await tokensOfRead({ refresh: true })).toBe(0)
      } finally {
        await github.stop()
      }
    })
  },
)
