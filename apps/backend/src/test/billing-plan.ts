import { OpenAPIHono } from "@hono/zod-openapi"
import { contextStorage } from "hono/context-storage"
import { expect, vi } from "vitest"

import type { AppEnv } from "../app/env.js"
import { parseEnv } from "../config/env.js"
import { billingPlanSignature } from "../domain/billing.js"
import { setOrgFeature } from "../models/org-features.js"
import { createTestLogger } from "./hono-test-logger.js"

/** The two variables that turn billing on. */
const BILLING_TEST_ENV = {
  BILLING_URL: "https://billing.example.test",
  BILLING_SECRET: "0123456789abcdef".repeat(4),
}

/** Send the signed request of the billing service that sets a plan. */
export async function putBillingPlan(
  organizationId: string,
  body: unknown,
  options: {
    billing?: boolean
    timestamp?: number
    signature?: string
  } = {},
) {
  // The OpenWorkflow client connects on import.
  const { registerWebhookRoutes } = await import("../routes/webhooks.js")
  const { BILLING_URL: _url, BILLING_SECRET: _secret, ...off } = process.env
  const env = parseEnv(
    options.billing === false ? off : { ...off, ...BILLING_TEST_ENV },
  )
  const app = new OpenAPIHono<AppEnv>()
  app.use(contextStorage())
  app.use("*", async (c, next) => {
    c.set("env", env)
    c.set("log", createTestLogger())
    await next()
  })
  registerWebhookRoutes(app)
  const path = `/api/v1/webhook/billing/organizations/${organizationId}`
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000))
  const rawBody = JSON.stringify(body)
  const response = await app.request(`http://backend.test${path}`, {
    method: "PUT",
    headers: {
      "x-billing-timestamp": timestamp,
      "x-billing-signature":
        options.signature ??
        billingPlanSignature(BILLING_TEST_ENV.BILLING_SECRET, {
          timestamp,
          method: "PUT",
          path,
          rawBody,
        }),
    },
    body: rawBody,
  })
  return { status: response.status, body: await response.json() }
}

/**
 * Turn billing on for the deployment and for an organization.
 * `vi.unstubAllEnvs` ends it for the deployment.
 */
export async function turnBillingOn(organizationId: string) {
  await setOrgFeature(organizationId, "billing", "on")
  for (const [name, value] of Object.entries(BILLING_TEST_ENV))
    vi.stubEnv(name, value)
}

/** Set a plan as the billing service does. */
export async function setBillingPlan(
  organizationId: string,
  plan: {
    sourceLimit?: number | null
    state?: "active" | "ingestion_paused"
  } | null,
) {
  const answer = await putBillingPlan(organizationId, {
    v: 1,
    asOf: new Date().toISOString(),
    ref: null,
    plan: plan && {
      name: "Blue",
      sourceLimit: null,
      state: "active",
      ...plan,
    },
  })
  expect(answer).toMatchObject({ status: 200 })
}
