import { createHash } from "node:crypto"

import { trace } from "@opentelemetry/api"
import { and, eq, inArray } from "drizzle-orm"
import { evlog } from "evlog/hono"
import { Hono } from "hono"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../test/db.js"
import { recordSpans } from "../../test/spans.js"
import type { AppEnv } from "../app/env.js"
import { parseEnv } from "../config/env.js"
import { getSystemDb, initDb } from "../db/client.js"
import {
  apikeys,
  members,
  oauthAccessTokens,
  oauthClients,
  oauthConsents,
  oauthRefreshTokens,
  organizations,
  sessions,
} from "../db/schema/auth.js"
import { oauthGrantOrganizations } from "../db/schema/oauth_grant_organizations.js"
import { generateObjectId } from "../lib/id.js"
import {
  contextStorage,
  withTestRequestLogger,
} from "../test/hono-test-logger.js"
import { addOAuthConsent } from "../test/oauth-consent.js"
import { type CallPrincipal, listCallOrgs, resolveCallOrg } from "./call-org.js"
import { getAuth } from "./config.js"
import {
  resolveOAuthGrantReference,
  revokeConnectedApp,
  setOrganizations,
} from "./oauth-grants.js"
import { isOAuthGrantId, oauthAccessTokenClaims } from "./oauth-organization.js"
import {
  requireAuth,
  withBearerAuth,
  withCookieAuth,
  withMcpBearerAuth,
  withNetworkOrgContext,
  withOrgApiKeyAuth,
} from "./withAuth.js"

const spans = recordSpans()

/** A token row holds the hash of the token, and a client row of its secret. */
const hashed = (value: string) =>
  createHash("sha256").update(value).digest("base64url")

/**
 * User U is a member of org A (own seed) and org B (added row). Org C exists
 * but U is not a member. Each case builds its own grant id.
 */
describe("multi-org grants (Postgres)", () => {
  let seedA: SeededOrg | undefined
  let seedC: SeededOrg | undefined
  let userId = ""
  let orgA = { id: "", slug: "" }
  let orgB = { id: "", slug: "" }
  let orgC = { id: "", slug: "" }
  let sessionId = ""
  let clientId = ""
  const clientSecret = generateObjectId("secret")
  const grantIds: string[] = []

  beforeAll(async () => {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is required for this integration test")
    }
    seedA = await seedOrg()
    seedC = await seedOrg()
    userId = seedA.userId
    orgA = { id: seedA.orgId, slug: seedA.orgSlug }
    orgC = { id: seedC.orgId, slug: seedC.orgSlug }

    const db = getSystemDb()
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    orgB = { id: generateObjectId("org"), slug: `grant-b-${suffix}` }
    await db.insert(organizations).values({
      id: orgB.id,
      name: `Grant B ${suffix}`,
      slug: orgB.slug,
      createdAt: new Date(),
    })
    await db.insert(members).values({
      id: generateObjectId("member"),
      organizationId: orgB.id,
      userId,
      role: "member",
      createdAt: new Date(),
    })

    const [session] = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, userId))
      .limit(1)
    if (!session) throw new Error("sign-up did not store a session")
    sessionId = session.id
    clientId = `client_${suffix}`
    await db.insert(oauthClients).values({
      id: generateObjectId("oac"),
      clientId,
      clientSecret: hashed(clientSecret),
      tokenEndpointAuthMethod: "client_secret_post",
      redirectUris: ["http://localhost/callback"],
      createdAt: new Date(),
      updatedAt: new Date(),
      userId,
    })
  })

  afterAll(async () => {
    const db = getSystemDb()
    if (grantIds.length > 0) {
      await db
        .delete(oauthGrantOrganizations)
        .where(inArray(oauthGrantOrganizations.grantId, grantIds))
    }
    if (clientId) {
      await db.delete(oauthClients).where(eq(oauthClients.clientId, clientId))
    }
    if (orgB.id) {
      await db.delete(organizations).where(eq(organizations.id, orgB.id))
    }
    for (const seed of [seedC, seedA]) {
      if (!seed) continue
      // cleanupSeededOrg closes the pool, so open it again for the next seed.
      initDb(process.env.DATABASE_URL ?? "")
      await cleanupSeededOrg(seed)
    }
  })

  async function newGrant(orgIds: string[]): Promise<string> {
    const grantId = generateObjectId("ogr")
    grantIds.push(grantId)
    await setOrganizations({ grantId }, orgIds)
    return grantId
  }

  const addConsent = (
    referenceId: string | null,
    owner: { userId?: string; clientId?: string } = {},
  ) => addOAuthConsent({ userId, clientId, ...owner, referenceId })

  function oauth(referenceId: string | null): CallPrincipal {
    return {
      kind: "user",
      userId,
      oauthReferenceId: referenceId,
      personalApiKeyId: null,
    }
  }

  async function addMemberB(): Promise<void> {
    await getSystemDb()
      .insert(members)
      .values({
        id: generateObjectId("member"),
        organizationId: orgB.id,
        userId,
        role: "member",
        createdAt: new Date(),
      })
  }

  async function removeMemberB(): Promise<void> {
    await getSystemDb()
      .delete(members)
      .where(
        and(eq(members.organizationId, orgB.id), eq(members.userId, userId)),
      )
  }

  it("allows each org in the grant set when the user is a member", async () => {
    const grantId = await newGrant([orgA.id, orgB.id])
    expect(await resolveCallOrg(oauth(grantId), orgA.slug)).toEqual({
      ok: true,
      org: orgA,
    })
    expect(await resolveCallOrg(oauth(grantId), orgB.slug)).toEqual({
      ok: true,
      org: orgB,
    })
  })

  it("gives the same org_not_found for an org outside the set, an unknown org, and a foreign org", async () => {
    const grantId = await newGrant([orgA.id])
    const outside = await resolveCallOrg(oauth(grantId), orgB.slug)
    const unknown = await resolveCallOrg(oauth(grantId), "no-such-org-slug")
    const foreign = await resolveCallOrg(oauth(grantId), orgC.slug)
    expect(outside).toEqual({ ok: false, error: "org_not_found" })
    expect(unknown).toEqual(outside)
    expect(foreign).toEqual(outside)
  })

  it("does not allow an org in the set when the user is not a member", async () => {
    const grantId = await newGrant([orgA.id, orgC.id])
    expect(await resolveCallOrg(oauth(grantId), orgC.slug)).toEqual({
      ok: false,
      error: "org_not_found",
    })
  })

  it("denies the next call after the membership is removed", async () => {
    const grantId = await newGrant([orgA.id, orgB.id])
    expect((await resolveCallOrg(oauth(grantId), orgB.slug)).ok).toBe(true)
    await removeMemberB()
    try {
      expect(await resolveCallOrg(oauth(grantId), orgB.slug)).toEqual({
        ok: false,
        error: "org_not_found",
      })
      expect((await resolveCallOrg(oauth(grantId), orgA.slug)).ok).toBe(true)
    } finally {
      await addMemberB()
    }
  })

  it("denies an org after it is removed from the set, with no new token", async () => {
    const grantId = await newGrant([orgA.id, orgB.id])
    await setOrganizations({ grantId }, [orgA.id])
    expect(await resolveCallOrg(oauth(grantId), orgB.slug)).toEqual({
      ok: false,
      error: "org_not_found",
    })
    expect((await resolveCallOrg(oauth(grantId), orgA.slug)).ok).toBe(true)
  })

  it("denies every org after the grant is revoked", async () => {
    const grantId = await newGrant([orgA.id, orgB.id])
    const consentId = await addConsent(grantId)
    await revokeConnectedApp({ userId, consentId })
    expect(await resolveCallOrg(oauth(grantId), orgA.slug)).toEqual({
      ok: false,
      error: "org_not_found",
    })
    expect(await resolveCallOrg(oauth(grantId), undefined)).toEqual({
      ok: false,
      error: "org_not_found",
    })
  })

  it("reads a legacy referenceId (an org id) as a one-org set", async () => {
    expect(await resolveCallOrg(oauth(orgA.id), orgA.slug)).toEqual({
      ok: true,
      org: orgA,
    })
    expect(await resolveCallOrg(oauth(orgA.id), undefined)).toEqual({
      ok: true,
      org: orgA,
    })
    expect(await resolveCallOrg(oauth(orgA.id), orgB.slug)).toEqual({
      ok: false,
      error: "org_not_found",
    })
  })

  it("uses the only org of a one-org grant when the call names no org", async () => {
    const one = await newGrant([orgB.id])
    expect(await resolveCallOrg(oauth(one), undefined)).toEqual({
      ok: true,
      org: orgB,
    })
    const two = await newGrant([orgA.id, orgB.id])
    expect(await resolveCallOrg(oauth(two), undefined)).toEqual({
      ok: false,
      error: "org_required",
    })
  })

  it("denies an org API key that names another org", async () => {
    const principal: CallPrincipal = { kind: "org_api_key", orgId: orgA.id }
    expect(await resolveCallOrg(principal, orgA.slug)).toEqual({
      ok: true,
      org: orgA,
    })
    expect(await resolveCallOrg(principal, undefined)).toEqual({
      ok: true,
      org: orgA,
    })
    expect(await resolveCallOrg(principal, orgB.slug)).toEqual({
      ok: false,
      error: "org_not_found",
    })
    expect(await resolveCallOrg(principal, "no-such-org-slug")).toEqual({
      ok: false,
      error: "org_not_found",
    })
  })

  it("limits a personal API key with an org set, and keeps every membership without one", async () => {
    const [key] = await getSystemDb()
      .select({ id: apikeys.id })
      .from(apikeys)
      .where(
        and(eq(apikeys.referenceId, userId), eq(apikeys.configId, "default")),
      )
      .limit(1)
    if (!key) throw new Error("seed did not store a personal API key")
    const principal: CallPrincipal = {
      kind: "user",
      userId,
      oauthReferenceId: null,
      personalApiKeyId: key.id,
    }
    expect((await resolveCallOrg(principal, orgA.slug)).ok).toBe(true)
    expect((await resolveCallOrg(principal, orgB.slug)).ok).toBe(true)
    expect(await resolveCallOrg(principal, orgC.slug)).toEqual({
      ok: false,
      error: "org_not_found",
    })
    expect(await resolveCallOrg(principal, undefined)).toEqual({
      ok: false,
      error: "org_required",
    })
    await setOrganizations({ apiKeyId: key.id }, [orgA.id])
    try {
      expect(await resolveCallOrg(principal, orgB.slug)).toEqual({
        ok: false,
        error: "org_not_found",
      })
      expect(await resolveCallOrg(principal, orgA.slug)).toEqual({
        ok: true,
        org: orgA,
      })
      expect(await resolveCallOrg(principal, undefined)).toEqual({
        ok: true,
        org: orgA,
      })
    } finally {
      await setOrganizations({ apiKeyId: key.id }, [])
    }
  })

  it("stores each row for exactly one grant or one API key", async () => {
    const [key] = await getSystemDb()
      .select({ id: apikeys.id })
      .from(apikeys)
      .where(eq(apikeys.referenceId, userId))
      .limit(1)
    if (!key) throw new Error("seed did not store a personal API key")
    const db = getSystemDb()
    await expect(
      db.insert(oauthGrantOrganizations).values({ organizationId: orgA.id }),
    ).rejects.toThrow()
    await expect(
      db.insert(oauthGrantOrganizations).values({
        grantId: generateObjectId("ogr"),
        apiKeyId: key.id,
        organizationId: orgA.id,
      }),
    ).rejects.toThrow()
    const grantId = generateObjectId("ogr")
    grantIds.push(grantId)
    await db
      .insert(oauthGrantOrganizations)
      .values({ grantId, organizationId: orgA.id })
    await expect(
      db
        .insert(oauthGrantOrganizations)
        .values({ grantId, organizationId: orgA.id }),
    ).rejects.toThrow()
  })

  it("lets a cookie session use any org the user is a member of", async () => {
    const session: CallPrincipal = {
      kind: "user",
      userId,
      oauthReferenceId: null,
      personalApiKeyId: null,
    }
    expect((await resolveCallOrg(session, orgB.slug)).ok).toBe(true)
    expect(await resolveCallOrg(session, orgC.slug)).toEqual({
      ok: false,
      error: "org_not_found",
    })
  })

  it("lists the grant set ∩ live membership in slug order, for the server instructions", async () => {
    const both = await newGrant([orgA.id, orgB.id, orgC.id])
    const listed = await listCallOrgs(oauth(both))
    // orgC is in the set, but the user is not a member of it.
    expect(listed).toEqual(
      [orgA, orgB]
        .map((org) => ({ id: org.id, slug: org.slug }))
        .sort((a, b) => a.slug.localeCompare(b.slug)),
    )
    await removeMemberB()
    try {
      expect(await listCallOrgs(oauth(both))).toEqual([
        { id: orgA.id, slug: orgA.slug },
      ])
    } finally {
      await addMemberB()
    }
    expect(await listCallOrgs(oauth(orgA.id))).toEqual([
      { id: orgA.id, slug: orgA.slug },
    ])
    expect(await listCallOrgs({ kind: "org_api_key", orgId: orgB.id })).toEqual(
      [{ id: orgB.id, slug: orgB.slug }],
    )
    expect(await listCallOrgs(null)).toEqual([])
  })

  describe("consent grant reference", () => {
    async function grantOrgIds(grantId: string): Promise<string[]> {
      const rows = await getSystemDb()
        .select({ id: oauthGrantOrganizations.organizationId })
        .from(oauthGrantOrganizations)
        .where(eq(oauthGrantOrganizations.grantId, grantId))
      return rows.map((row) => row.id).sort()
    }

    async function withClient(run: (client: string) => Promise<void>) {
      const client = `${clientId}_${Math.random().toString(36).slice(2, 8)}`
      await getSystemDb()
        .insert(oauthClients)
        .values({
          id: generateObjectId("oac"),
          clientId: client,
          redirectUris: ["http://localhost/callback"],
          createdAt: new Date(),
          updatedAt: new Date(),
          userId,
        })
      try {
        await run(client)
      } finally {
        await getSystemDb()
          .delete(oauthClients)
          .where(eq(oauthClients.clientId, client))
      }
    }

    it("returns the org id and makes no grant outside the consent request", async () => {
      await withClient(async (client) => {
        expect(
          await resolveOAuthGrantReference({
            userId,
            clientId: client,
            organizationIds: [orgA.id],
            consent: false,
          }),
        ).toBe(orgA.id)
        expect(
          await resolveOAuthGrantReference({
            userId,
            clientId: null,
            organizationIds: [orgA.id],
            consent: false,
          }),
        ).toBe(orgA.id)
      })
    })

    it("refuses to make a grant in a consent request with no client id", async () => {
      await expect(
        resolveOAuthGrantReference({
          userId,
          clientId: null,
          organizationIds: [orgA.id],
          consent: true,
        }),
      ).rejects.toThrow()
    })

    it("returns the newest consent reference outside the consent request", async () => {
      await withClient(async (client) => {
        const grantId = await newGrant([orgA.id, orgB.id])
        await addConsent(grantId, { clientId: client })
        expect(
          await resolveOAuthGrantReference({
            userId,
            clientId: client,
            organizationIds: [orgB.id],
            consent: false,
          }),
        ).toBe(grantId)
      })
    })

    it("sets the grant to exactly the selected orgs on a new consent", async () => {
      await withClient(async (client) => {
        const grantId = await newGrant([orgA.id, orgB.id])
        await addConsent(grantId, { clientId: client })
        expect(
          await resolveOAuthGrantReference({
            userId,
            clientId: client,
            organizationIds: [orgA.id],
            consent: true,
          }),
        ).toBe(grantId)
        expect(await grantOrgIds(grantId)).toEqual([orgA.id])
      })
    })

    it("makes a new grant on consent when the newest consent is legacy", async () => {
      await withClient(async (client) => {
        await addConsent(orgA.id, { clientId: client })
        const grantId = await resolveOAuthGrantReference({
          userId,
          clientId: client,
          organizationIds: [orgB.id],
          consent: true,
        })
        grantIds.push(grantId)
        expect(isOAuthGrantId(grantId)).toBe(true)
        expect(await grantOrgIds(grantId)).toEqual([orgB.id])
      })
    })
  })

  describe("revokeConnectedApp", () => {
    it("deletes only the consents and tokens of that user", async () => {
      const grantId = await newGrant([orgA.id])
      const otherUserId = seedC?.userId ?? ""
      const db = getSystemDb()
      const consentId = await addConsent(grantId)
      await addConsent(grantId, { userId: otherUserId })
      await revokeConnectedApp({ userId, consentId })
      const left = await db
        .select({ userId: oauthConsents.userId })
        .from(oauthConsents)
        .where(eq(oauthConsents.referenceId, grantId))
      expect(left).toEqual([{ userId: otherUserId }])
      expect(await resolveCallOrg(oauth(grantId), orgA.slug)).toEqual({
        ok: false,
        error: "org_not_found",
      })
      await db
        .delete(oauthConsents)
        .where(eq(oauthConsents.referenceId, grantId))
    })
  })

  describe("over HTTP", () => {
    function createApp() {
      const app = new Hono<AppEnv>()
      app.use(contextStorage())
      app.use(evlog())
      app.use(withTestRequestLogger)
      app.use("*", async (c, next) => {
        c.set(
          "env",
          parseEnv(process.env as Record<string, string | undefined>),
        )
        c.set("user", null)
        c.set("session", null)
        c.set("oauthReferenceId", null)
        c.set("oauthClientId", null)
        c.set("orgApiKey", null)
        c.set("personalApiKeyId", null)
        c.set("orgSlug", null)
        c.set("orgId", null)
        await next()
      })
      app.use(
        "/mcp",
        withMcpBearerAuth,
        withCookieAuth,
        withOrgApiKeyAuth,
        requireAuth,
        withNetworkOrgContext,
      )
      app.post("/mcp", (c) => c.json({ orgId: c.get("orgId") }))
      // A REST route of an organization, with the chain of `/api/v1/:orgSlug`.
      app.use(
        "/orgs/:orgSlug",
        withCookieAuth,
        withBearerAuth,
        requireAuth,
        withNetworkOrgContext,
      )
      app.get("/orgs/:orgSlug", (c) => c.json({ orgId: c.get("orgId") }))
      // A REST route that reads no organization.
      app.use("/me", withCookieAuth, withBearerAuth, requireAuth)
      app.get("/me", (c) => c.json({ userId: c.get("user")?.id }))
      return app
    }

    afterEach(async () => {
      await getSystemDb()
        .delete(oauthConsents)
        .where(eq(oauthConsents.clientId, clientId))
    })

    /** The row of a token that Better Auth stores, and the token. */
    function storedToken(
      referenceId: string | null,
      of: { userId?: string } = {},
    ) {
      const token = `opaque_${generateObjectId("tok")}`
      return {
        token,
        row: {
          token: hashed(token),
          clientId,
          ...(of.userId ? {} : { sessionId }),
          userId: of.userId ?? userId,
          referenceId,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
          createdAt: new Date(),
          scopes: ["openid"],
        },
      }
    }

    /** An opaque access token, without a consent. */
    async function opaqueFor(
      referenceId: string | null,
      of: { userId?: string } = {},
    ): Promise<string> {
      const { token, row } = storedToken(referenceId, of)
      await getSystemDb()
        .insert(oauthAccessTokens)
        .values({ id: generateObjectId("oat"), ...row })
      return token
    }

    async function opaqueTokenFor(referenceId: string): Promise<string> {
      await addConsent(referenceId)
      return opaqueFor(referenceId)
    }

    async function call(token: string, orgSlug?: string) {
      const query = orgSlug ? `?orgSlug=${orgSlug}` : ""
      return createApp().request(`http://backend.test/mcp${query}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      })
    }

    it("lets one token reach each org in its grant", async () => {
      const grantId = await newGrant([orgA.id, orgB.id])
      const token = await opaqueTokenFor(grantId)
      const a = await call(token, orgA.slug)
      expect(a.status).toBe(200)
      expect(await a.json()).toEqual({ orgId: orgA.id })
      const b = await call(token, orgB.slug)
      expect(b.status).toBe(200)
      expect(await b.json()).toEqual({ orgId: orgB.id })
    })

    it("denies the same token after an untick, and the same way as an unknown org", async () => {
      const grantId = await newGrant([orgA.id, orgB.id])
      const token = await opaqueTokenFor(grantId)
      await setOrganizations({ grantId }, [orgA.id])
      const unticked = await call(token, orgB.slug)
      const unknown = await call(token, "no-such-org-slug")
      expect(unticked.status).toBe(404)
      expect(unknown.status).toBe(404)
      expect(await unticked.json()).toEqual(await unknown.json())
    })

    it("asks for an org when a multi-org grant call names none", async () => {
      const grantId = await newGrant([orgA.id, orgB.id])
      const token = await opaqueTokenFor(grantId)
      const response = await call(token)
      expect(response.status).toBe(400)
    })

    it("keeps a legacy org-bound token working", async () => {
      const token = await opaqueTokenFor(orgA.id)
      const response = await call(token)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ orgId: orgA.id })
      expect((await call(token, orgB.slug)).status).toBe(404)
    })

    /** A signed access token, with the claims that the OAuth server gives it. */
    async function jwtFor(
      referenceId: string | null,
      of: { userId?: string; clientId?: string | null } = {},
    ): Promise<string> {
      const client = of.clientId === undefined ? clientId : of.clientId
      const env = parseEnv(process.env as Record<string, string | undefined>)
      const { token } = await getAuth().api.signJWT({
        body: {
          payload: {
            sub: of.userId ?? userId,
            ...(of.userId ? {} : { sid: sessionId }),
            scope: "openid",
            ...(client ? { azp: client } : {}),
            ...oauthAccessTokenClaims(referenceId),
            aud: env.AUTH_BASE_URL,
            iss: new URL("/.auth/api/v1/auth", env.AUTH_BASE_URL).toString(),
          },
        },
      })
      return token
    }

    function authRequest(path: string, init: RequestInit) {
      const { AUTH_BASE_URL } = parseEnv(
        process.env as Record<string, string | undefined>,
      )
      return getAuth().handler(
        new Request(
          new URL(`/.auth/api/v1/auth/oauth2/${path}`, AUTH_BASE_URL),
          init,
        ),
      )
    }

    const userInfo = async (authorization: string) =>
      (await authRequest("userinfo", { headers: { authorization } })).status

    const introspect = async (token: string, hint = "access_token") => {
      const response = await authRequest("introspect", {
        method: "POST",
        body: new URLSearchParams({
          token,
          token_type_hint: hint,
          client_id: clientId,
          client_secret: clientSecret,
        }),
      })
      return ((await response.json()) as { active?: boolean }).active
    }

    const rest = async (token: string, path: string) =>
      (
        await createApp().request(`http://backend.test${path}`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).status
    const restOrg = (token: string) => rest(token, `/orgs/${orgA.slug}`)
    const noOrg = (token: string) => rest(token, "/me")

    /** The answer to one token on each kind of route. */
    const answers = async (token: string) => ({
      mcp: (await call(token, orgA.slug)).status,
      restOrg: await restOrg(token),
      noOrg: await noOrg(token),
      userInfo: await userInfo(`Bearer ${token}`),
      active: await introspect(token),
    })
    const live = {
      mcp: 200,
      restOrg: 200,
      noOrg: 200,
      userInfo: 200,
      active: true,
    }
    const refused = {
      mcp: 401,
      restOrg: 401,
      noOrg: 401,
      userInfo: 401,
      active: false,
    }

    const consentRow = (id: string) => eq(oauthConsents.id, id)

    describe.each([
      ["a grant", () => newGrant([orgA.id])],
      ["a legacy org", async () => orgA.id],
      ["no reference", async () => null],
    ])("the connection of %s", (_, reference) => {
      it.each([
        ["a signed", jwtFor],
        ["an opaque", opaqueFor],
      ])(
        "ends for %s token on each route, and only for the user that revokes it",
        async (_kind, tokenFor) => {
          const referenceId = await reference()
          const consentId = await addConsent(referenceId)
          const otherUserId = seedC?.userId ?? ""
          const otherConsent = await addConsent(referenceId, {
            userId: otherUserId,
          })
          const token = await tokenFor(referenceId)
          const otherToken = await tokenFor(referenceId, {
            userId: otherUserId,
          })
          expect(await answers(token)).toEqual(live)

          // Only the consent is gone: the row of an opaque token is still there.
          const [consent] = await getSystemDb()
            .delete(oauthConsents)
            .where(consentRow(consentId))
            .returning()
          if (!consent) throw new Error("the consent was not there")
          expect(await answers(token)).toEqual(refused)
          const response = await call(token, orgA.slug)
          expect(response.headers.get("www-authenticate")).toContain(
            "The access token was revoked",
          )
          await getSystemDb().insert(oauthConsents).values(consent)
          expect(await answers(token)).toEqual(live)

          expect(await revokeConnectedApp({ userId, consentId })).toBe(true)
          expect(await answers(token)).toEqual(refused)
          expect(await answers(otherToken)).toMatchObject({
            noOrg: 200,
            userInfo: 200,
            active: true,
          })
          await revokeConnectedApp({
            userId: otherUserId,
            consentId: otherConsent,
          })
        },
      )

      it("ends for a refresh token that a client introspects", async () => {
        const referenceId = await reference()
        const consentId = await addConsent(referenceId)
        const { token, row } = storedToken(referenceId)
        await getSystemDb()
          .insert(oauthRefreshTokens)
          .values({ id: generateObjectId("ort"), ...row })
        expect(await introspect(token, "refresh_token")).toBe(true)
        expect(await introspect(`bearer  ${token}`, "refresh_token")).toBe(true)
        await getSystemDb().delete(oauthConsents).where(consentRow(consentId))
        expect(await introspect(token, "refresh_token")).toBe(false)
        expect(await introspect(`bearer  ${token}`, "refresh_token")).toBe(
          false,
        )
      })
    })

    // Better Auth reads each of these forms, so each one gets the same answer.
    it.each([
      ["a signed", jwtFor],
      ["an opaque", opaqueFor],
    ])(
      "treats %s token the same in each form that Better Auth reads",
      async (kind, tokenFor) => {
        const grantId = await newGrant([orgA.id])
        const consentId = await addConsent(grantId)
        const token = await tokenFor(grantId)
        const values = [token]
        // The signature of a JWT can hold a space.
        if (kind === "a signed")
          values.push(`${token.slice(0, -4)} ${token.slice(-4)}`)
        const forms = values.flatMap((value) => [
          `Bearer ${value}`,
          `bearer   ${value}`,
          `BEARER\t${value}`,
          value,
        ])
        // The user info refuses `DPoP` for each token that has no DPoP key.
        const introspectedForms = [...forms, `DPoP ${token}`]
        const each = async () => ({
          userInfo: await Promise.all(forms.map(userInfo)),
          body: await Promise.all(
            values.map(
              async (value) =>
                (
                  await authRequest("userinfo", {
                    method: "POST",
                    body: new URLSearchParams({ access_token: value }),
                  })
                ).status,
            ),
          ),
          active: await Promise.all(
            introspectedForms.map((form) => introspect(form)),
          ),
        })
        expect(await each()).toEqual({
          userInfo: forms.map(() => 200),
          body: values.map(() => 200),
          active: introspectedForms.map(() => true),
        })
        await getSystemDb().delete(oauthConsents).where(consentRow(consentId))
        expect(await each()).toEqual({
          userInfo: forms.map(() => 401),
          body: values.map(() => 401),
          active: introspectedForms.map(() => false),
        })
      },
    )

    it.each([
      ["a signed", jwtFor],
      ["an opaque", opaqueFor],
    ])(
      "reads the consent of %s token one time for each request",
      async (_kind, tokenFor) => {
        const grantId = await newGrant([orgA.id])
        const consentId = await addConsent(grantId)
        const token = await tokenFor(grantId)
        const consentReads = async (request: () => Promise<unknown>) => {
          spans.reset()
          // A query has a span only inside another span.
          const answer = await trace
            .getTracer("test")
            .startActiveSpan("request", (span) =>
              request().finally(() => span.end()),
            )
          const reads = spans
            .finishedSpans()
            .filter((span) =>
              String(span.attributes["db.query.text"]).includes(
                "oauth_consents",
              ),
            ).length
          return { answer, reads }
        }
        expect(
          await consentReads(async () => (await call(token, orgA.slug)).json()),
        ).toEqual({ answer: { orgId: orgA.id }, reads: 1 })
        for (const route of [restOrg, noOrg])
          expect(await consentReads(() => route(token))).toEqual({
            answer: 200,
            reads: 1,
          })
        expect(await consentReads(() => userInfo(`Bearer ${token}`))).toEqual({
          answer: 200,
          reads: 1,
        })
        expect(await consentReads(() => introspect(token))).toEqual({
          answer: true,
          reads: 1,
        })
        await revokeConnectedApp({ userId, consentId })
      },
    )

    it("does not accept the token of a revoked connection again after a new consent", async () => {
      const consentId = await addConsent(orgA.id)
      const token = await jwtFor(orgA.id)
      await revokeConnectedApp({ userId, consentId })
      const grantId = await newGrant([orgA.id])
      const renewed = await addConsent(grantId)
      expect(await answers(token)).toEqual(refused)
      expect(await answers(await jwtFor(grantId))).toEqual(live)
      await revokeConnectedApp({ userId, consentId: renewed })
    })

    it("accepts the signed token of a client with no consent only while the server lets the client skip the consent page", async () => {
      const skips = `${clientId}_skips`
      await getSystemDb()
        .insert(oauthClients)
        .values({
          id: generateObjectId("oac"),
          clientId: skips,
          redirectUris: ["http://localhost/callback"],
          skipConsent: true,
          createdAt: new Date(),
          updatedAt: new Date(),
          userId,
        })
      const token = await jwtFor(orgA.id, { clientId: skips })
      expect((await call(token)).status).toBe(200)
      await getSystemDb()
        .update(oauthClients)
        .set({ skipConsent: false })
        .where(eq(oauthClients.clientId, skips))
      expect((await call(token)).status).toBe(401)
      await getSystemDb()
        .delete(oauthClients)
        .where(eq(oauthClients.clientId, skips))
      expect((await call(token)).status).toBe(401)
    })

    it("refuses the token of a revoked grant also while its client can skip the consent page", async () => {
      const setSkip = (skipConsent: boolean) =>
        getSystemDb()
          .update(oauthClients)
          .set({ skipConsent })
          .where(eq(oauthClients.clientId, clientId))
      const grantId = await newGrant([orgA.id])
      const consentId = await addConsent(grantId)
      const token = await jwtFor(grantId)
      await setSkip(true)
      try {
        expect(await answers(token)).toEqual(live)
        await revokeConnectedApp({ userId, consentId })
        expect(await answers(token)).toEqual(refused)
      } finally {
        await setSkip(false)
      }
    })

    it("refuses a signed token that names an org and no client", async () => {
      expect(
        (await call(await jwtFor(orgA.id, { clientId: null }))).status,
      ).toBe(401)
      expect(
        (await call(await jwtFor(null, { clientId: null }), orgA.slug)).status,
      ).toBe(200)
    })

    it("lets a personal API key reach a named membership and asks for an org without one", async () => {
      const key = seedA?.personalApiKey ?? ""
      const named = await createApp().request(
        `http://backend.test/mcp?orgSlug=${orgB.slug}`,
        { method: "POST", headers: { "x-api-key": key } },
      )
      expect(named.status).toBe(200)
      expect(await named.json()).toEqual({ orgId: orgB.id })
      const bare = await createApp().request("http://backend.test/mcp", {
        method: "POST",
        headers: { "x-api-key": key },
      })
      expect(bare.status).toBe(400)
      const foreign = await createApp().request(
        `http://backend.test/mcp?orgSlug=${orgC.slug}`,
        { method: "POST", headers: { "x-api-key": key } },
      )
      expect(foreign.status).toBe(404)
    })

    it("denies an org API key that names another org", async () => {
      const response = await createApp().request(
        `http://backend.test/mcp?orgSlug=${orgB.slug}`,
        {
          method: "POST",
          headers: { "x-api-key": seedA?.orgApiKey ?? "" },
        },
      )
      expect(response.status).toBe(404)
    })
  })
})
