import { type OpenAPIHono, z } from "@hono/zod-openapi"
import type { Context } from "hono"

import type { AppEnv } from "../../../app/env.js"
import {
  billingSettings,
  isSignedPlanRequest,
} from "../../../domain/billing.js"
import { storeOrganizationPlan } from "../../../models/organization-plan.js"
import { applyAttribution } from "../../../observability/attribution.js"

const PlanRequestSchema = z.object({
  v: z.literal(1),
  asOf: z.iso.datetime({ offset: true }),
  ref: z.string().min(1).nullable(),
  plan: z
    .object({
      name: z.string().min(1),
      sourceLimit: z.int32().nonnegative().nullable(),
      state: z.enum(["active", "ingestion_paused"]),
    })
    .nullable(),
})

/** The billing service sets the plan of one organization (ADR-083). */
async function handlePlan(c: Context<AppEnv>) {
  const settings = billingSettings(c.var.env)
  if (!settings)
    return c.json({ code: "billing_off", error: "Billing is off" }, 404)

  const rawBody = new Uint8Array(await c.req.arrayBuffer())
  if (
    !isSignedPlanRequest(settings.secret, {
      timestamp: c.req.header("x-billing-timestamp"),
      signature: c.req.header("x-billing-signature"),
      method: c.req.method,
      path: new URL(c.req.url).pathname,
      rawBody,
    })
  )
    return c.json({ code: "unauthorized", error: "Unauthorized" }, 401)

  let json: unknown
  try {
    json = JSON.parse(new TextDecoder().decode(rawBody))
  } catch {
    json = undefined
  }
  const body = PlanRequestSchema.safeParse(json)
  if (!body.success)
    return c.json(
      { code: "invalid_request", error: z.prettifyError(body.error) },
      400,
    )

  const organizationId = c.req.param("organizationId") ?? ""
  const stored = await storeOrganizationPlan(organizationId, {
    ref: body.data.ref,
    plan: body.data.plan,
    asOf: new Date(body.data.asOf),
  })
  if (!stored)
    return c.json(
      { code: "organization_not_found", error: "Organization not found" },
      404,
    )
  applyAttribution({ "ctxpipe.org.id": organizationId })
  return c.json({ ...stored, asOf: stored.asOf.toISOString() }, 200)
}

export function registerBillingWebhookRoute(app: OpenAPIHono<AppEnv>) {
  app.put(
    "/api/v1/webhook/billing/organizations/:organizationId",
    // The body limit is in `registerWebhookRoutes`, before this handler.
    (c) => handlePlan(c),
  )
}
