import { eq } from "drizzle-orm"
import { SignJWT } from "jose"
import { HttpResponse, http } from "msw"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../test/db.js"
import { useMswServer } from "../../test/msw.js"
import { createApp } from "../app/app.js"
import { getSystemDb, withOrgDbContext } from "../db/client.js"
import { accounts } from "../db/schema/auth.js"
import { connections } from "../db/schema/connections.js"
import { pendingAccounts } from "../db/schema/pending_accounts.js"
import { hasLinkedAtlassianAccount } from "../models/atlassian-connector.js"
import { getGithubUserAccessToken } from "../models/github-installation.js"
import { resetBetterAuthForTests } from "./config.js"
import { encryptStoredProviderTokens } from "./encrypt-stored-tokens.js"

const authSecret = "stored-tokens-test-secret-of-32-chars-min"
const base = "http://localhost:3000"
/** The encrypted form that Better Auth stores. */
const encrypted = expect.stringMatching(/^([0-9a-f]{2})+$/)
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
    HttpResponse.json({ account_id: "atl-forge", name: "Forge test" }),
  ),
)

describe("stored tokens of sign-in providers (Postgres)", () => {
  let seed: SeededOrg

  beforeAll(async () => {
    // Better Auth reads these when seedOrg creates the auth instance.
    vi.stubEnv("AUTH_SECRET", authSecret)
    vi.stubEnv("AUTH_BASE_URL", base)
    vi.stubEnv("GITHUB_CLIENT_ID", "github-client-id")
    vi.stubEnv("GITHUB_CLIENT_SECRET", "github-client-secret")
    resetBetterAuthForTests()
    seed = await seedOrg()
  })

  afterAll(async () => {
    await cleanupSeededOrg(seed)
    vi.unstubAllEnvs()
    resetBetterAuthForTests()
  })

  async function storeAccount(
    providerId: "github" | "atlassian",
    tokens: { accessToken: string; refreshToken?: string },
  ) {
    const id = `acc_${providerId}_${seed.userId}`
    const db = getSystemDb()
    await db.delete(accounts).where(eq(accounts.id, id))
    await db.insert(accounts).values({
      id,
      accountId: `${providerId}-${seed.userId}`,
      providerId,
      userId: seed.userId,
      updatedAt: linkedAt,
      ...tokens,
    })
    return id
  }

  async function storedAccount(id: string) {
    const [row] = await getSystemDb()
      .select()
      .from(accounts)
      .where(eq(accounts.id, id))
    return row
  }

  it("encrypts plain-text tokens once, and GitHub still gets the same token", async () => {
    const id = await storeAccount("github", {
      accessToken: "ghu_plain",
      refreshToken: "ghr_plain",
    })
    await expect(getGithubUserAccessToken(seed.userId)).resolves.toBe(
      "ghu_plain",
    )

    await encryptStoredProviderTokens()

    const first = await storedAccount(id)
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
    expect(await storedAccount(id)).toEqual(first)
  })

  it("encrypts the tokens of an Atlassian link that waits for confirmation", async () => {
    const id = `pend_${seed.userId}`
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
    await storeAccount("github", { accessToken: "ghu_before_rotation" })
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
    const db = getSystemDb()
    await db.delete(accounts).where(eq(accounts.providerId, "atlassian"))
    const connectionId = `con_forge_${seed.userId}`
    await withOrgDbContext(seed.orgId, (orgDb) =>
      orgDb.insert(connections).values({
        id: connectionId,
        orgId: seed.orgId,
        type: "forge",
        config: {
          atlassianOAuthClientId: "client",
          atlassianOAuthClientSecret: "client-secret",
        },
      }),
    )
    const state = await new SignJWT({
      org: seed.orgId,
      connectionId,
      returnTo: `/${seed.orgSlug}/connectors`,
      cv: "verifier",
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(seed.userId)
      .setExpirationTime("10m")
      .sign(new TextEncoder().encode(authSecret))
    const app = createApp()
    const connect = () =>
      app.request(
        `${base}/api/v1/integrations/atlassian/callback?${new URLSearchParams({ code: "code", state })}`,
        { headers: { cookie: seed.cookie } },
      )

    // The insert, then the update of a row that an old release stored.
    for (const prepare of [
      async () => undefined,
      async () => {
        await db
          .update(accounts)
          .set({ accessToken: "plain", refreshToken: "plain" })
          .where(eq(accounts.accountId, "atl-forge"))
        await expect(hasLinkedAtlassianAccount(seed.userId)).resolves.toBe(true)
      },
    ]) {
      await prepare()
      const res = await connect()
      expect(res.status).toBe(302)
      const rows = await db
        .select()
        .from(accounts)
        .where(eq(accounts.accountId, "atl-forge"))
      expect(rows).toMatchObject([
        {
          userId: seed.userId,
          accessToken: encrypted,
          refreshToken: encrypted,
        },
      ])
      await expect(hasLinkedAtlassianAccount(seed.userId)).resolves.toBe(true)
    }
  })
})
