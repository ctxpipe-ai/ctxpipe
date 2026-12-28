import { eq } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import { afterAll, beforeAll, expect, it } from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { withOrgIdContext } from "../../auth/withAuth.js"
import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { repositories } from "../../db/schema/repositories.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { generateObjectId } from "../../lib/id.js"
import { saveGitlabConnection } from "../../models/gitlab-connector.js"
import { listOrgLinkedRepositories } from "../../models/workspaces.js"
import { usePlainGitNetwork } from "../../services/git/plain-git-remote.js"
import { githubCoverage } from "../../test/github-coverage.js"
import { insertProjectedSourceRows } from "../../test/workspace-links-fixture.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { resolveLinkedReadRevision } from "./resolve-revision.js"

const tokens: string[] = []
useMswServer(
  ...githubCoverage().handlers,
  http.get(
    "https://gitlab.com/api/v4/projects/:path/repository/branches",
    ({ request }) => {
      tokens.push(request.headers.get("authorization") ?? "")
      return HttpResponse.json([{ name: "main" }])
    },
  ),
)

let org: Awaited<ReturnType<typeof seedSourcesOrg>>
let restoreNetwork: (() => void) | undefined
let tip: string

beforeAll(async () => {
  org = await seedSourcesOrg("linked_plain_git")
  const repository = await org.gitRepository()
  tip = await repository.commit({ "README.md": "# Web\n" })
  restoreNetwork = usePlainGitNetwork({
    lookup: async () => [{ address: "172.65.251.78" }],
    // Only the URL with `.git` reads the local repository.
    gitConfig: [
      [`url.${repository.dir}.insteadOf`, "https://gitlab.com/acme/web.git"],
      ["protocol.file.allow", "always"],
    ],
  })
  await saveGitlabConnection({
    orgId: org.orgId,
    env: parseEnv(process.env),
    accessToken: "glpat-fixture",
    tokenName: "ctxpipe",
    tokenExpiresAt: null,
  })
})

afterAll(async () => {
  restoreNetwork?.()
  await org?.cleanup()
})

/** The tip check of one linked plain git repository. */
async function check(slug: string, scope: { url: string; commit?: string }) {
  const workspaceId = await org.addWorkspace(slug)
  await org.coverWorkspaceRepository(workspaceId)
  await withOrgDbContext(org.orgId, async (db) => {
    await db
      .update(workspaces)
      .set({ desiredSha: "a".repeat(40) })
      .where(eq(workspaces.id, workspaceId))
    await db.insert(repositories).values({
      id: generateObjectId("repo"),
      orgId: org.orgId,
      name: slug,
      gitUrl: scope.url,
    })
    await insertProjectedSourceRows(db, [
      {
        id: generateObjectId("wsrc"),
        orgId: org.orgId,
        workspaceId,
        sourceKey: `sources/git/${slug}.md`,
        provider: "git",
        connectionId: null,
        scope,
        status: "ok",
        statusDetail: null,
        revision: "a".repeat(40),
      },
    ])
  })
  return withOrgIdContext({ id: org.orgId, slug: org.orgId }, async () => {
    const link = (await listOrgLinkedRepositories(org.orgId)).find(
      (row) => row.workspaceId === workspaceId,
    )
    const resolved = await resolveLinkedReadRevision({
      orgId: org.orgId,
      linkId: link?.id ?? "",
      env: parseEnv(process.env),
    })
    return resolved?.revision.sha
  })
}

it("reads the tip of a linked gitlab.com repository with the token of the organization", async () => {
  expect(await check("web", { url: "https://gitlab.com/acme/web" })).toBe(tip)
  expect(tokens).toEqual(["Bearer glpat-fixture"])
})

it("keeps the commit that the source file pins, and asks no host", async () => {
  tokens.length = 0
  const commit = "c".repeat(40)
  expect(
    await check("pinned", { url: "https://gitlab.com/acme/pinned", commit }),
  ).toBe(commit)
  expect(tokens).toEqual([])
})
