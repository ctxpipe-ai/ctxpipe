import { sql } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import { expect, it } from "vitest"

import { withOrgIdContext } from "../../../auth/withAuth.js"
import { parseEnv } from "../../../config/env.js"
import { getSystemDb, withOrgDbContext } from "../../../db/client.js"
import { organizations } from "../../../db/schema/auth.js"
import { workspaces } from "../../../db/schema/workspaces.js"
import { upsertInstallation } from "../../../models/github-installation.js"
import { getWorkspaceById } from "../../../models/workspaces.js"
import { withNativeHydrationFixture } from "../../../test/native-hydration-fixture.js"
import { processGithubWebhookPayload } from "./github.js"

it(
  "binds a Paste workspace when the deployment App gets access to its repository",
  { timeout: 45_000 },
  async () => {
    // Coverage reads the repository id, so GitHub must answer `repos.get`.
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable" },
      async (f) => {
        await f.handle.cancel()
        const env = parseEnv(process.env)
        // Write the connection directory, as the hosted install does.
        const connection = await upsertInstallation(f.org.id, 123456789, env)
        let covered = false
        // Until access is given, GitHub refuses a token for the repository.
        f.server.use(
          http.post(
            "https://api.github.com/app/installations/123456789/access_tokens",
            async ({ request }) => {
              const body = (await request.clone().json()) as {
                repositories?: string[]
              }
              if (!covered && body.repositories?.includes("added-later"))
                return HttpResponse.json(
                  {
                    message:
                      "There is at least one repository that does not exist or is not accessible to the parent installation.",
                  },
                  { status: 422 },
                )
              return undefined
            },
          ),
        )
        const pastedId = `${f.workspaceId}_pasted`
        await withOrgDbContext(f.org.id, (db) =>
          db.insert(workspaces).values({
            id: pastedId,
            orgId: f.org.id,
            slug: "added-later",
            displayName: "Added later",
            workspaceRepositoryUrl: "https://github.com/fixture/added-later",
            writeStatus: "read_only",
          }),
        )
        const errors: string[] = []
        const ctx = {
          env,
          log: { error: (error: Error) => errors.push(error.message) },
        } as unknown as Parameters<typeof processGithubWebhookPayload>[2]
        let deliveries = 0
        const event = (action: string, fullName: string) =>
          processGithubWebhookPayload(
            "installation_repositories",
            {
              action,
              installation: { id: 123456789 },
              repositories_added: [{ full_name: fullName }],
            },
            ctx,
            { deliveryId: `delivery-${f.id}-${++deliveries}` },
          )
        const tipChecks = async () =>
          (
            await getSystemDb().execute(sql`
              select 1
              from openworkflow.workflow_runs
              where workflow_name = 'workspace-tip-check'
                and input->>'orgId' = ${f.org.id}
            `)
          ).rows.length
        const pasted = () =>
          withOrgIdContext(f.org, () => getWorkspaceById(pastedId))

        await event("added", "fixture/added-later")
        expect(await pasted()).toMatchObject({ githubConnectionId: null })

        covered = true
        await event("removed", "fixture/added-later")
        expect(await pasted()).toMatchObject({ githubConnectionId: null })
        // An access change for another repository does not check this one.
        await event("added", "fixture/other")
        expect(await pasted()).toMatchObject({ githubConnectionId: null })

        // The check of the earlier events ended, so it serves no later event.
        await getSystemDb().execute(sql`
          update openworkflow.workflow_runs
          set status = 'completed'
          where workflow_name = 'workspace-tip-check'
            and input->>'orgId' = ${f.org.id}
        `)
        const before = await tipChecks()
        await event("added", "fixture/added-later")
        expect(await pasted()).toMatchObject({
          githubConnectionId: connection.id,
          writeStatus: "unknown",
        })
        // The rebind and the event together queue one check of the org.
        expect(await tipChecks()).toBe(before + 1)
        expect(errors).toEqual([])
      },
    )
  },
)

it.each([
  ["installation_repositories", "removed"],
  ["installation_repositories", "added"],
  ["installation", "suspend"],
  ["installation", "unsuspend"],
  ["installation", "new_permissions_accepted"],
])(
  "%s %s checks the access of each organization on the installation, and events that come together share the check",
  { timeout: 45_000 },
  async (eventName, action) => {
    await withNativeHydrationFixture({ github: true }, async (f) => {
      await f.handle.cancel()
      const env = parseEnv(process.env)
      const installationId = Math.floor(Math.random() * 1_000_000_000)
      const second = {
        id: `${f.org.id}_b`,
        slug: `${f.id}-b`,
        name: "Second",
        createdAt: new Date(),
      }
      await getSystemDb().insert(organizations).values(second)
      const orgIds = [f.org.id, second.id]
      for (const orgId of orgIds)
        await upsertInstallation(orgId, installationId, env)
      const errors: string[] = []
      const deliver = (deliveryId: string) =>
        processGithubWebhookPayload(
          eventName,
          {
            action,
            installation: { id: installationId },
            repositories_added: [],
            repositories_removed: [{ full_name: "fixture/knowledge" }],
          },
          {
            env,
            log: { error: (error: Error) => errors.push(error.message) },
          } as unknown as Parameters<typeof processGithubWebhookPayload>[2],
          { deliveryId },
        )
      await deliver(`delivery-${f.id}-1`)
      await deliver(`delivery-${f.id}-2`)

      const { rows } = await getSystemDb().execute<{ org: string }>(sql`
        select input->>'orgId' as org
        from openworkflow.workflow_runs
        where workflow_name = 'workspace-tip-check'
          and input->>'orgId' in (${f.org.id}, ${second.id})
          and idempotency_key like 'tip-check-requested:%'
        order by 1
      `)
      expect(rows.map((row) => row.org)).toEqual([...orgIds].sort())
      expect(errors).toEqual([])
    })
  },
)
