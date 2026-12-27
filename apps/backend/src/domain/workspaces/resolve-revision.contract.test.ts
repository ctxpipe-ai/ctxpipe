import { eq } from "drizzle-orm"
import { expect, it } from "vitest"

import { withOrgIdContext } from "../../auth/withAuth.js"
import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { GIT_REMOTE_ACCESS_MESSAGES } from "../../services/git/clone-tree.js"
import { withNativeHydrationFixture } from "../../test/native-hydration-fixture.js"
import { resolveWorkspaceReadRevision } from "./resolve-revision.js"

it(
  "reads with a new token after the remote refused the last read, because GitHub can have revoked the cached one",
  { timeout: 45_000 },
  async () => {
    await withNativeHydrationFixture({ github: true }, async (f) => {
      await f.handle.cancel()
      const tokensOfRead = async () => {
        const before = f.tokenRequests.length
        const resolved = await withOrgIdContext(f.org, () =>
          resolveWorkspaceReadRevision({
            orgId: f.org.id,
            workspaceId: f.workspaceId,
            env: parseEnv(process.env),
            refresh: true,
          }),
        )
        expect(resolved?.token).toBeTruthy()
        return f.tokenRequests.length - before
      }
      await tokensOfRead()
      expect(await tokensOfRead()).toBe(0)

      await withOrgDbContext(f.org.id, (db) =>
        db
          .update(workspaces)
          .set({
            hydrateStatus: "failed",
            hydrateError: GIT_REMOTE_ACCESS_MESSAGES.denied,
          })
          .where(eq(workspaces.id, f.workspaceId)),
      )
      expect(await tokensOfRead()).toBe(1)
    })
  },
)
