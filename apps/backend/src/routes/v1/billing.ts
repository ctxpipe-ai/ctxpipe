import { OpenAPIHono } from "@hono/zod-openapi"
import { eq } from "drizzle-orm"

import type { AppEnv } from "../../app/env.js"
import { getSystemDb } from "../../db/client.js"
import { organizations } from "../../db/schema/auth.js"
import { billingSettings, billingStartUrl } from "../../domain/billing.js"
import { getStoredOrganizationPlan } from "../../models/organization-plan.js"

/**
 * The Billing link of the organization settings: it sends the browser of an
 * owner or an admin to the billing service of the deployment (ADR-083). It is
 * a page to open, not an API operation, so it is not in the OpenAPI document.
 */
export const billingRoutes = new OpenAPIHono<AppEnv>().get("/", async (c) => {
  const settings = billingSettings(c.var.env)
  const orgId = c.get("orgId")
  const user = c.get("user")
  const [organization] =
    settings && orgId
      ? await getSystemDb()
          .select({ name: organizations.name, slug: organizations.slug })
          .from(organizations)
          .where(eq(organizations.id, orgId))
      : []
  if (!settings || !orgId || !user || !organization)
    return c.json({ error: "Not found" }, 404)

  const stored = await getStoredOrganizationPlan(orgId)
  // The URL holds a token, so no cache keeps the answer.
  c.header("Cache-Control", "no-store")
  return c.redirect(
    billingStartUrl(settings, {
      organizationId: orgId,
      organizationName: organization.name,
      email: user.email,
      ref: stored?.ref ?? null,
      returnUrl: new URL(
        `/${organization.slug}/organization/settings`,
        c.var.env.AUTH_BASE_URL,
      ).href,
    }),
    302,
  )
})
