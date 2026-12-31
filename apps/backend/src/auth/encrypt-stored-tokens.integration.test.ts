import { eq } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { type SeededOrg, seedOrg } from "../../test/db.js"
import { useMswServer } from "../../test/msw.js"
import { closeDb, getSystemDb, withOrgDbContext } from "../db/client.js"
import { ownerUrlForMigrate } from "../db/owner-migrate-url.js"
import { runMigrations } from "../db/run-migrations.js"
import { accounts } from "../db/schema/auth.js"
import { connections } from "../db/schema/connections.js"
import { pendingAccounts } from "../db/schema/pending_accounts.js"
import { hasLinkedAtlassianAccount } from "../models/atlassian-connector.js"
import { getGithubUserAccessToken } from "../models/github-installation.js"
import { getAuth, resetBetterAuthForTests } from "./config.js"
import { encryptStoredProviderTokens } from "./encrypt-stored-tokens.js"

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
// The backfill changes each row of its tables, so it gets a database of its own.
const database = `ctxpipe_test_tokens_${suffix}`
// A role of this run only, so that the shared ctxpipe_app is not changed.
const roleName = `ctxpipe_app_tokens_${suffix}`
const authSecret = "stored-tokens-test-secret-of-32-chars-min"
const base = "http://localhost:3000"
/** The encrypted form that Better Auth stores. */
const encrypted = expect.stringMatching(/^([0-9a-f]{2}){41,}$/)
const linkedAt = new Date("2026-01-02T03:04:05Z")

useMswServer(
  http.post("https://auth.atlassian.com/oauth/token", () =>
    HttpResponse.json({
      access_token: "atlassian-access",
      refresh_token: "atlassian-refresh",
      expires_in: 3600,
      scope: "read:me offline_access",
    }),
  ),
  http.get("https://api.atlassian.com/me", () =>
    HttpResponse.json({ account_id: `atl-${suffix}`, name: "Forge test" }),
  ),
)

describe("stored tokens of sign-in providers (Postgres)", () => {
  let admin: pg.Client
  let seed: SeededOrg

  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    const ownerUrl = new URL(ownerUrlForMigrate(process.env.DATABASE_URL))
    admin = new pg.Client({ connectionString: ownerUrl.toString() })
    await admin.connect()
    await admin.query(`create database "${database}"`)
    ownerUrl.pathname = `/${database}`
    await runMigrations({
      connectionString: ownerUrl.toString(),
      appRolePassword: "role-password-1",
      roleName,
    })
    vi.stubEnv("DATABASE_URL", ownerUrl.toString())
    vi.stubEnv("AUTH_SECRET", authSecret)
    vi.stubEnv("AUTH_BASE_URL", base)
    vi.stubEnv("GITHUB_CLIENT_ID", "github-client-id")
    vi.stubEnv("GITHUB_CLIENT_SECRET", "github-client-secret")
    resetBetterAuthForTests()
    seed = await seedOrg()
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    resetBetterAuthForTests()
    await closeDb()
    await admin?.query(`drop database if exists "${database}" with (force)`)
    await admin?.query(`drop role if exists "${roleName}"`)
    await admin?.end()
  })

  const githubRowId = `acc_github_${suffix}`

  async function storeGithubAccount(tokens: {
    accessToken: string
    refreshToken?: string
  }) {
    const db = getSystemDb()
    await db.delete(accounts).where(eq(accounts.id, githubRowId))
    await db.insert(accounts).values({
      id: githubRowId,
      accountId: `github-${suffix}`,
      providerId: "github",
      userId: seed.userId,
      updatedAt: linkedAt,
      ...tokens,
    })
  }

  async function storedGithubAccount() {
    const [row] = await getSystemDb()
      .select()
      .from(accounts)
      .where(eq(accounts.id, githubRowId))
    return row
  }

  it("encrypts plain-text tokens once, and GitHub still gets the same token", async () => {
    await storeGithubAccount({
      accessToken: "ghu_plain",
      refreshToken: "ghr_plain",
    })
    await expect(getGithubUserAccessToken(seed.userId)).resolves.toBe(
      "ghu_plain",
    )

    await encryptStoredProviderTokens()

    const first = await storedGithubAccount()
    expect(first).toMatchObject({
      accessToken: encrypted,
      refreshToken: encrypted,
      // The app uses the newest linked account, so the time must not change.
      updatedAt: linkedAt,
    })
    await expect(getGithubUserAccessToken(seed.userId)).resolves.toBe(
      "ghu_plain",
    )

    await encryptStoredProviderTokens()
    expect(await storedGithubAccount()).toEqual(first)
  })

  it("encrypts an old GitHub token, which is 40 hex characters", async () => {
    const token = "0123456789abcdef0123456789abcdef01234567"
    await storeGithubAccount({ accessToken: token })

    await encryptStoredProviderTokens()

    expect(await storedGithubAccount()).toMatchObject({
      accessToken: encrypted,
    })
    await expect(getGithubUserAccessToken(seed.userId)).resolves.toBe(token)
  })

  it("leaves the envelope form of Better Auth as it is", async () => {
    const accessToken = `$ba$1$${"0f".repeat(48)}`
    await storeGithubAccount({ accessToken })

    await encryptStoredProviderTokens()

    expect(await storedGithubAccount()).toMatchObject({ accessToken })
  })

  it.each(["get-access-token", "refresh-token"])(
    "gives no provider token to a session over HTTP: %s",
    async (path) => {
      await storeGithubAccount({
        accessToken: "ghu_not_for_http",
        refreshToken: "ghr_not_for_http",
      })
      const res = await getAuth().handler(
        new Request(`${base}/.auth/api/v1/auth/${path}`, {
          method: "POST",
          headers: {
            origin: base,
            "content-type": "application/json",
            cookie: seed.cookie,
          },
          body: JSON.stringify({ accountId: githubRowId }),
        }),
      )
      expect(res.status).toBe(404)
      expect(await res.text()).not.toContain("not_for_http")
      // The backend itself still gets the token.
      await expect(getGithubUserAccessToken(seed.userId)).resolves.toBe(
        "ghu_not_for_http",
      )
    },
  )

  it("encrypts the tokens of an Atlassian link that waits for confirmation", async () => {
    const id = `pend_${suffix}`
    await getSystemDb()
      .insert(pendingAccounts)
      .values({
        id,
        accountId: "atl-pending",
        providerId: "atlassian",
        userId: seed.userId,
        accessToken: "atlassian-plain",
        refreshToken: null,
        expiresAt: new Date(Date.now() + 60_000),
        conflictingAccountId: "acc_other",
      })

    await encryptStoredProviderTokens()

    const [row] = await getSystemDb()
      .select()
      .from(pendingAccounts)
      .where(eq(pendingAccounts.id, id))
    expect(row).toMatchObject({ accessToken: encrypted, refreshToken: null })
  })

  it("gives no GitHub token, and no error, after AUTH_SECRET changes", async () => {
    await storeGithubAccount({ accessToken: "ghu_before_rotation" })
    await encryptStoredProviderTokens()
    vi.stubEnv("AUTH_SECRET", "another-secret-of-this-test-32-chars-min")
    resetBetterAuthForTests()
    try {
      await expect(
        getGithubUserAccessToken(seed.userId),
      ).resolves.toBeUndefined()
    } finally {
      vi.stubEnv("AUTH_SECRET", authSecret)
      resetBetterAuthForTests()
    }
  })

  it("stores encrypted tokens when a user connects Atlassian for Confluence, new and again", async () => {
    const connectionId = `con_forge_${suffix}`
    await withOrgDbContext(seed.orgId, (db) =>
      db.insert(connections).values({
        id: connectionId,
        orgId: seed.orgId,
        type: "forge",
        config: {
          atlassianOAuthClientId: "client",
          atlassianOAuthClientSecret: "client-secret",
        },
      }),
    )
    // The app imports the OpenWorkflow client, which reads DATABASE_URL on import.
    const { createApp } = await import("../app/app.js")
    const app = createApp()
    const headers = { cookie: seed.cookie }

    async function connectAndExpectEncrypted() {
      const started = await app.request(
        `${base}/${seed.orgSlug}/api/v1/org/atlassian-oauth/authorize?${new URLSearchParams({ connectionId })}`,
        { headers },
      )
      expect(started.status).toBe(302)
      const state =
        new URL(started.headers.get("location") ?? "").searchParams.get(
          "state",
        ) ?? ""
      const res = await app.request(
        `${base}/api/v1/integrations/atlassian/callback?${new URLSearchParams({ code: "code", state })}`,
        { headers },
      )
      expect(res.status).toBe(302)
      const rows = await getSystemDb()
        .select()
        .from(accounts)
        .where(eq(accounts.accountId, `atl-${suffix}`))
      expect(rows).toMatchObject([
        {
          userId: seed.userId,
          accessToken: encrypted,
          refreshToken: encrypted,
        },
      ])
      await expect(hasLinkedAtlassianAccount(seed.userId)).resolves.toBe(true)
    }

    await connectAndExpectEncrypted()
    // A row that an older release stored.
    await getSystemDb()
      .update(accounts)
      .set({ accessToken: "plain", refreshToken: "plain" })
      .where(eq(accounts.accountId, `atl-${suffix}`))
    await expect(hasLinkedAtlassianAccount(seed.userId)).resolves.toBe(true)
    await connectAndExpectEncrypted()
  })
})
