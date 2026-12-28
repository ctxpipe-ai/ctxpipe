import { and, eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import { getSystemDb } from "../../db/client.js"
import { members } from "../../db/schema/auth.js"
import { setOrgFeature } from "../../models/org-features.js"
import { storeOrganizationPlan } from "../../models/organization-plan.js"
import { withTestLogger } from "../../test/with-test-logger.js"

// The app loads the conversation graph, which builds its model at import time. The OpenWorkflow client reads its namespace on import: keep
// these runs apart from other files.
vi.hoisted(() => {
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key")
  const id = `billing_link_${Date.now()}_${Math.random().toString(36).slice(2)}`
  vi.stubEnv("OPENWORKFLOW_NAMESPACE_ID", id)
})

describe("the Billing link (Postgres)", () => {
  let seed: SeededOrg

  async function request(
    path: string,
    options: { billing: boolean; headers?: Record<string, string> },
  ) {
    const { createApp } = await import("../../app/app.js")
    vi.stubEnv(
      "BILLING_URL",
      options.billing ? "https://billing.example.test" : "",
    )
    vi.stubEnv(
      "BILLING_SECRET",
      options.billing ? "0123456789abcdef".repeat(4) : "",
    )
    const app = createApp()
    return withTestLogger(async () =>
      app.request(`http://backend.test${path}`, {
        headers: options.headers ?? { cookie: seed.cookie },
      }),
    )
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
    await setOrgFeature(seed.orgId, "billing", "on")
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

  const status = async (billing: boolean) =>
    (
      await request(`/${seed.orgSlug}/api/v1/billing/status`, { billing })
    ).json()

  it("answers 404 when billing is off", async () => {
    expect((await link({ billing: false })).status).toBe(404)
    expect(await status(false)).toEqual({ enabled: false })
  })

  it("answers 404 when the flag of the organization is off", async () => {
    expect(await status(true)).toEqual({ enabled: true })
    await setOrgFeature(seed.orgId, "billing", "off")
    try {
      expect((await link({ billing: true })).status).toBe(404)
      expect(await status(true)).toEqual({ enabled: false })
    } finally {
      await setOrgFeature(seed.orgId, "billing", "on")
    }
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
