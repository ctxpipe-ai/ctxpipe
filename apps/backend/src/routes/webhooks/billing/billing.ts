import { type OpenAPIHono, z } from "@hono/zod-openapi"
import { bodyLimit } from "hono/body-limit"
import { createMiddleware } from "hono/factory"

import type { AppEnv } from "../../../app/env.js"
import { organizationPlans } from "../../../db/schema/organization-plans.js"
import {
  billingSettings,
  isSignedPlanRequest,
} from "../../../domain/billing.js"
import { storeOrganizationPlan } from "../../../models/organization-plan.js"
import { enforceSourceLimit } from "../../../models/workspace-sources.js"
import { applyAttribution } from "../../../observability/attribution.js"
import { enqueueRequestedTipCheck } from "../../../openworkflow/enqueue-workspace-tip-check.js"
import { resumePausedIngestion } from "../../../openworkflow/ingestion-pause.js"

const PlanRequestSchema = z.object({
  v: z.literal(1),
  // A Date holds milliseconds. A finer time would lose its order, so it is
  // refused.
  asOf: z.iso
    .datetime({ offset: true })
    .refine((value) => !/\.\d{4}/.test(value), "At most milliseconds"),
  ref: z.string().min(1).nullable(),
  plan: z
    .object({
      name: z.string().min(1),
      sourceLimit: z.int().nonnegative().nullable(),
      state: z.enum(organizationPlans.state.enumValues),
    })
    .nullable(),
})

/** The billing service sets the plan of one organization (ADR-083). */
export function registerBillingWebhookRoute(app: OpenAPIHono<AppEnv>) {
  app.put(
    "/api/v1/webhook/billing/organizations/:organizationId",
    // Before the body limit: with billing off, each request gets the 404.
    createMiddleware<AppEnv>(async (c, next) => {
      if (billingSettings(c.var.env)) return next()
      return c.json({ code: "billing_off", error: "Billing is off" }, 404)
    }),
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) => c.json({ error: "Payload too large" }, 413),
    }),
    async (c) => {
      const rawBody = new Uint8Array(await c.req.arrayBuffer())
      if (
        !isSignedPlanRequest(billingSettings(c.var.env)?.secret, {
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

      const organizationId = c.req.param("organizationId")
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
      // Billing sends each plan again every day, which covers a failure here.
      // The new limit applies before a run that a pause held goes on.
      await enforceSourceLimit(organizationId)
      if (stored.plan?.state !== "ingestion_paused")
        await resumePausedIngestion(organizationId)
      // The check starts the sources that have a place now, and finds the
      // commits of the linked repositories that a pause held.
      await enqueueRequestedTipCheck(organizationId, c.get("log"))
      return c.json({ ...stored, asOf: stored.asOf.toISOString() }, 200)
    },
  )
}
