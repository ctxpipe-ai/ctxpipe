import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto"

import type { Env } from "../config/env.js"

/**
 * The signed messages between ctxpipe and the billing service of the
 * deployment (ADR-083). Each direction derives its own key from the one
 * shared secret, so a signature of one direction is not valid for the other.
 */
type BillingKeyUse = "ctxpipe-billing-link-v1" | "ctxpipe-billing-plan-v1"

type BillingSettings = { url: string; secret: string }

/** The billing service of the deployment, or null when billing is off. */
export function billingSettings(
  env: Pick<Env, "BILLING_URL" | "BILLING_SECRET">,
): BillingSettings | null {
  return env.BILLING_URL && env.BILLING_SECRET
    ? { url: env.BILLING_URL, secret: env.BILLING_SECRET }
    : null
}

/** HKDF-SHA256 of the UTF-8 bytes of the secret: no salt, 32 bytes. */
export function billingKey(secret: string, use: BillingKeyUse): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "", use, 32))
}

/** The page of the billing service for one organization, valid for 120 seconds. */
export function billingStartUrl(
  settings: BillingSettings,
  link: {
    organizationId: string
    organizationName: string
    email: string
    ref: string | null
    returnUrl: string
  },
): string {
  const exp = Math.floor(Date.now() / 1000) + 120
  const payload = Buffer.from(JSON.stringify({ v: 1, ...link, exp })).toString(
    "base64url",
  )
  const signature = createHmac(
    "sha256",
    billingKey(settings.secret, "ctxpipe-billing-link-v1"),
  )
    .update(payload)
    .digest("base64url")
  return `${settings.url.replace(/\/+$/, "")}/start?token=${payload}.${signature}`
}

/** The hex signature of a request that sets a plan. */
export function billingPlanSignature(
  secret: string,
  request: {
    timestamp: string
    method: string
    path: string
    rawBody: string | Uint8Array
  },
): string {
  return createHmac("sha256", billingKey(secret, "ctxpipe-billing-plan-v1"))
    .update(`${request.timestamp}.${request.method}.${request.path}.`)
    .update(request.rawBody)
    .digest("hex")
}

/**
 * Whether the billing service signed the request, not more than 300 seconds
 * from now.
 */
export function isSignedPlanRequest(
  secret: string | undefined,
  request: {
    timestamp: string | undefined
    signature: string | undefined
    method: string
    path: string
    rawBody: Uint8Array
  },
): boolean {
  const { timestamp, signature } = request
  if (!secret || !timestamp || !/^\d{1,12}$/.test(timestamp) || !signature)
    return false
  const age = Math.abs(Date.now() / 1000 - Number(timestamp))
  if (age > 300) return false
  const expected = Buffer.from(
    billingPlanSignature(secret, { ...request, timestamp }),
  )
  const given = Buffer.from(signature)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/** What a user reads when an action must wait for the end of a pause. */
export const INGESTION_PAUSED_MESSAGE =
  "Ingestion is paused for this organization. An owner or admin can open Billing in the organization settings to make it active again."
