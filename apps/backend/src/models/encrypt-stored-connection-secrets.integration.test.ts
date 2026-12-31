import { eq, sql } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { createIsolatedDatabase } from "../../test/isolated-database.js"
import { useMswServer } from "../../test/msw.js"
import { parseEnv } from "../config/env.js"
import { closeDb, getSystemDb, withOrgDbContext } from "../db/client.js"
import { connections } from "../db/schema/connections.js"
import { decryptForgeSecret } from "../lib/connection-config.js"
import { encryptConnectionSecret } from "../lib/connection-secrets.js"
import { seedSourcesOrg } from "../test/workspace-sources-fixture.js"
import {
  patchForgeConnectionTypedConfig,
  upsertForgeInstallationFromEvent,
} from "./atlassian-connector.js"
import { getAtlassianOauthCredsForForgeConnection } from "./atlassian-oauth-creds.js"
import { upsertConnectionDirectory } from "./connection-directory.js"
import { encryptStoredConnectionSecrets } from "./encrypt-stored-connection-secrets.js"

const plainForge = {
  status: "installed",
  cloudId: "cloud-acme",
  appSystemToken: "plain-system-token",
  forgeScopedApiToken: "plain-api-token",
  atlassianOAuthClientId: "client-id",
  atlassianOAuthClientSecret: "plain-client-secret",
}
const ciphertext = expect.stringMatching(/^ctxv1:/)
const encryptedForge = {
  ...plainForge,
  appSystemToken: ciphertext,
  forgeScopedApiToken: ciphertext,
  atlassianOAuthClientSecret: ciphertext,
}

const forgeAuthorizations: (string | null)[] = []
useMswServer(
  http.post("https://api.atlassian.com/graphql", ({ request }) => {
    forgeAuthorizations.push(request.headers.get("authorization"))
    return HttpResponse.json({ errors: [{ message: "stop here" }] })
  }),
)

describe("stored secrets of connections (Postgres)", () => {
  let database: Awaited<ReturnType<typeof createIsolatedDatabase>>
  let seed: Awaited<ReturnType<typeof seedSourcesOrg>>

  beforeAll(async () => {
    database = await createIsolatedDatabase("connection_secrets")
    vi.stubEnv("DATABASE_URL", database.url)
    seed = await seedSourcesOrg("connection_secrets")
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    await closeDb()
    await database?.drop()
  })

  async function stored(id: string) {
    const [row] = await withOrgDbContext(seed.orgId, (db) =>
      db.select().from(connections).where(eq(connections.id, id)),
    )
    if (!row) throw new Error(`no connection ${id}`)
    return row
  }

  async function addStored(type: "forge" | "notion", config: object) {
    const id = await seed.addConnection(type, config)
    await upsertConnectionDirectory(await stored(id))
    return id
  }

  const read = (value: unknown) =>
    decryptForgeSecret(String(value), parseEnv(process.env))

  it("encrypts plain-text Confluence and Notion secrets once", async () => {
    const forge = await addStored("forge", plainForge)
    const notion = await addStored("notion", {
      status: "installed",
      accessToken: "plain-access",
      refreshToken: "plain-refresh",
    })
    const before = await stored(forge)

    await encryptStoredConnectionSecrets()

    const first = await stored(forge)
    expect(first.config).toEqual(encryptedForge)
    expect(first.updatedAt).toEqual(before.updatedAt)
    expect(read(first.config.appSystemToken)).toBe("plain-system-token")
    expect(read(first.config.forgeScopedApiToken)).toBe("plain-api-token")
    expect(read(first.config.atlassianOAuthClientSecret)).toBe(
      "plain-client-secret",
    )
    const firstNotion = await stored(notion)
    expect(firstNotion.config).toMatchObject({
      accessTokenEnc: ciphertext,
      refreshTokenEnc: ciphertext,
    })
    expect(JSON.stringify(firstNotion.config)).not.toContain("plain-")

    await encryptStoredConnectionSecrets()
    expect(await stored(forge)).toEqual(first)
    expect(await stored(notion)).toEqual(firstNotion)
  })

  it("encrypts plain text, and keeps ciphertext, when a write merges the config", async () => {
    const id = await addStored("forge", plainForge)

    await patchForgeConnectionTypedConfig(seed.orgId, id, {
      provisionStatus: "running",
    })
    const patched = (await stored(id)).config
    expect(patched).toMatchObject(encryptedForge)

    await upsertForgeInstallationFromEvent({
      orgId: seed.orgId,
      connectionId: id,
      cloudId: "cloud-acme",
      status: "installed",
    })
    expect((await stored(id)).config).toMatchObject({
      appSystemToken: patched.appSystemToken,
      forgeScopedApiToken: patched.forgeScopedApiToken,
      atlassianOAuthClientSecret: patched.atlassianOAuthClientSecret,
    })
    await expect(
      getAtlassianOauthCredsForForgeConnection(seed.orgId, id),
    ).resolves.toEqual({
      clientId: "client-id",
      clientSecret: "plain-client-secret",
    })
  })

  it("does not decrypt a ciphertext that a person sends as a secret", async () => {
    const copied = encryptConnectionSecret(
      "secret-of-another-org",
      parseEnv(process.env),
    )
    const id = await addStored("forge", plainForge)

    await patchForgeConnectionTypedConfig(seed.orgId, id, {
      atlassianOAuthClientSecret: copied,
    })

    await expect(
      getAtlassianOauthCredsForForgeConnection(seed.orgId, id),
    ).resolves.toEqual({ clientId: "client-id", clientSecret: copied })
  })

  it("clears the old step results of forge-provision, and no other result", async () => {
    const addStepResult = async (workflow: string, stepName: string) => {
      const id = crypto.randomUUID()
      await getSystemDb().execute(sql`
        insert into openworkflow.workflow_runs
          (namespace_id, id, workflow_name, status, config, attempts, created_at, updated_at)
        values ('test', ${id}, ${workflow}, 'completed', '{}', 1, now(), now())
      `)
      await getSystemDb().execute(sql`
        insert into openworkflow.step_attempts
          (namespace_id, id, workflow_run_id, step_name, kind, status, config, output, created_at, updated_at)
        values ('test', ${id}, ${id}, ${stepName}, 'function', 'completed', '{}',
          ${JSON.stringify({ row: plainForge })}::jsonb, now(), now())
      `)
      return id
    }
    const old = await addStepResult("forge-provision", "load-connection")
    const kept = [
      await addStepResult("forge-provision", "stage-forge-app"),
      await addStepResult("other-workflow", "load-connection"),
    ]

    await encryptStoredConnectionSecrets()

    const { rows } = await getSystemDb().execute<{ id: string }>(sql`
      select id from openworkflow.step_attempts
      where namespace_id = 'test' and output is not null
    `)
    const withResult = rows.map((row) => row.id)
    expect(withResult.sort()).toEqual(kept.sort())
    expect(withResult).not.toContain(old)
  })

  it.each(["plain text", "ciphertext"])(
    "provisions with a token stored as %s, and stores no secret in a step result",
    async (form) => {
      const id = await addStored("forge", {
        ...plainForge,
        confluenceSiteHost: "acme.atlassian.net",
        forgeOperatorEmail: "operator@example.com",
      })
      if (form === "ciphertext") await encryptStoredConnectionSecrets()
      const token = (await stored(id)).config.forgeScopedApiToken
      forgeAuthorizations.length = 0
      // The workflow imports the OpenWorkflow client, which reads DATABASE_URL.
      const { forgeProvision } =
        await import("../openworkflow/workflows/forge-provision.js")
      const results: unknown[] = []
      const result = await forgeProvision.fn({
        input: { orgId: seed.orgId, orgSlug: "acme", connectionId: id },
        step: {
          run: async (_config: unknown, run: () => unknown) => {
            const output = await run()
            results.push(output)
            return output
          },
        },
        run: { id: "run_test" },
      } as unknown as Parameters<typeof forgeProvision.fn>[0])

      expect(result).toMatchObject({
        code: "forge_developer_space_ensure_failed",
      })
      expect(forgeAuthorizations[0]).toBe(
        `Basic ${Buffer.from("operator@example.com:plain-api-token").toString("base64")}`,
      )
      const text = JSON.stringify(results)
      expect(text).toContain("acme.atlassian.net")
      expect(text).not.toContain("plain-")
      expect(text).not.toContain("ctxv1:")
      expect(text).not.toContain(String(token))
    },
  )
})
