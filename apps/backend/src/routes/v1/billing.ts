import { OpenAPIHono } from "@hono/zod-openapi"
import { eq } from "drizzle-orm"

import type { AppEnv } from "../../app/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { organizations } from "../../db/schema/auth.js"
import { organizationPlans } from "../../db/schema/organization-plans.js"
import { billingSettings, billingStartUrl } from "../../domain/billing.js"
import { billingAppliesTo } from "../../models/organization-plan.js"

/**
 * `GET /status` tells the organization settings whether to show the Billing
 * link. `GET /` is that link: it sends the browser of an owner or an admin to
 * the billing service of the deployment (ADR-083). It is a page to open, not
 * an API operation. Neither route is in the OpenAPI document.
 */
export const billingRoutes = new OpenAPIHono<AppEnv>()
  .get("/status", async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Not found" }, 404)
    return c.json({ enabled: await billingAppliesTo(orgId) }, 200)
  })
  .get("/", async (c) => {
    const settings = billingSettings(c.var.env)
    const orgId = c.get("orgId")
    const user = c.get("user")
    if (!settings || !orgId || !user || !(await billingAppliesTo(orgId)))
      return c.json({ error: "Not found" }, 404)
    const [organization] = await withOrgDbContext(orgId, (db) =>
      db
        .select({
          name: organizations.name,
          slug: organizations.slug,
          ref: organizationPlans.billingRef,
        })
        .from(organizations)
        .leftJoin(
          organizationPlans,
          eq(organizationPlans.organizationId, organizations.id),
        )
        .where(eq(organizations.id, orgId)),
    )
    if (!organization) return c.json({ error: "Not found" }, 404)

    // The URL holds a token, so no cache keeps the answer.
    c.header("Cache-Control", "no-store")
    return c.redirect(
      billingStartUrl(settings, {
        organizationId: orgId,
        organizationName: organization.name,
        email: user.email,
        ref: organization.ref,
        returnUrl: new URL(
          `/${organization.slug}/organization/settings`,
          c.var.env.AUTH_BASE_URL,
        ).href,
      }),
      302,
    )
  })
