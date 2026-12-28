import { OpenAPIHono } from "@hono/zod-openapi"
import { and, eq } from "drizzle-orm"
import { evlog } from "evlog/hono"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import type { AppEnv } from "../../app/env.js"
import { parseEnv } from "../../config/env.js"
import { getSystemDb } from "../../db/client.js"
import { members } from "../../db/schema/auth.js"
import { storeOrganizationPlan } from "../../models/organization-plan.js"
import {
  contextStorage,
  withTestRequestLogger,
} from "../../test/hono-test-logger.js"
import { registerAuthRoutes } from "../auth.js"
import { registerV1Routes } from "./index.js"

// registerV1Routes loads the conversation graph, which builds its model at
// import time. The OpenWorkflow client reads its namespace on import: keep
// these runs apart from other files.
vi.hoisted(() => {
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key")
  const id = `billing_link_${Date.now()}_${Math.random().toString(36).slice(2)}`
  vi.stubEnv("OPENWORKFLOW_NAMESPACE_ID", id)
})

describe("the Billing link (Postgres)", () => {
  let seed: SeededOrg

  function request(
    path: string,
    options: { billing: boolean; headers?: Record<string, string> },
  ) {
    const env = parseEnv({
      ...process.env,
      BILLING_URL: options.billing ? "https://billing.example.test" : undefined,
      BILLING_SECRET: options.billing
        ? "0123456789abcdef".repeat(4)
        : undefined,
    })
    const app = new OpenAPIHono<AppEnv>()
    app.use(contextStorage())
    app.use(evlog())
    app.use(withTestRequestLogger)
    app.use("*", async (c, next) => {
      c.set("env", env)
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
    registerAuthRoutes(app)
    registerV1Routes(app)
    return app.request(`http://backend.test${path}`, {
      headers: options.headers ?? { cookie: seed.cookie },
    })
  }

  const link = (options: Parameters<typeof request>[1]) =>
    request(`/${seed.orgSlug}/api/v1/billing`, options)

  async function setRole(role: string) {
    await getSystemDb()
      .update(members)
      .set({ role })
      .where(
        and(
          eq(members.organizationId, seed.orgId),
          eq(members.userId, seed.userId),
        ),
      )
  }

  beforeAll(async () => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required for this integration test")
    seed = await seedOrg()
  })

  afterAll(async () => {
    const { closeOpenWorkflowClient } =
      await import("../../openworkflow/client.js")
    await closeOpenWorkflowClient()
    if (seed) await cleanupSeededOrg(seed)
    vi.unstubAllEnvs()
  })

  it.each([true, false])("the UI config says billing: %s", async (billing) => {
    const config = await request("/.auth/api/config", { billing })
    expect(await config.json()).toMatchObject({ billing })
  })

  it("answers 404 when billing is off", async () => {
    expect((await link({ billing: false })).status).toBe(404)
  })

  it.each(["owner", "admin"])("sends an %s to billing", async (role) => {
    await setRole(role)
    try {
      const response = await link({ billing: true })
      expect(response.status).toBe(302)
      expect(response.headers.get("cache-control")).toBe("no-store")
      // The billing service checks that the Referer has the origin of the
      // app. The default policy of a browser sends it.
      expect(response.headers.get("referrer-policy")).toBeNull()
      const location = new URL(response.headers.get("location") ?? "")
      expect(location.origin + location.pathname).toBe(
        "https://billing.example.test/start",
      )
      const [payload = ""] = (location.searchParams.get("token") ?? "").split(
        ".",
      )
      const token = JSON.parse(Buffer.from(payload, "base64url").toString())
      expect(token).toMatchObject({
        v: 1,
        organizationId: seed.orgId,
        email: seed.email,
        ref: null,
      })
      expect(new URL(token.returnUrl).pathname).toBe(
        `/${seed.orgSlug}/organization/settings`,
      )
    } finally {
      await setRole("owner")
    }
  })

  it("holds the stored reference", async () => {
    await storeOrganizationPlan(seed.orgId, {
      ref: "ref_1",
      plan: null,
      asOf: new Date(),
    })
    const response = await link({ billing: true })
    const token = new URL(
      response.headers.get("location") ?? "",
    ).searchParams.get("token")
    expect(
      JSON.parse(
        Buffer.from(token?.split(".")[0] ?? "", "base64url").toString(),
      ),
    ).toMatchObject({ ref: "ref_1" })
  })

  it("refuses a member, and an API key of an owner", async () => {
    await setRole("member")
    try {
      expect((await link({ billing: true })).status).toBe(403)
    } finally {
      await setRole("owner")
    }
    const withKey = await link({
      billing: true,
      headers: { "x-api-key": seed.personalApiKey },
    })
    expect(withKey.status).toBe(403)
  })
})
