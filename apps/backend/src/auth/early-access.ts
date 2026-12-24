import { createPublicKey, type KeyObject, verify } from "node:crypto"

import { defineRequestState } from "@better-auth/core/context"
import type { GenericEndpointContext } from "better-auth"
import { APIError } from "better-auth/api"
import { and, eq, gt, sql } from "drizzle-orm"
import { decodeJwt } from "jose"
import { z } from "zod"

import {
  EARLY_ACCESS_ORGANIZATION_APPROVAL,
  EARLY_ACCESS_ORGANIZATION_APPROVAL_MESSAGE,
  EARLY_ACCESS_ORGANIZATION_LIMIT,
  EARLY_ACCESS_ORGANIZATION_LIMIT_MESSAGE,
  EARLY_ACCESS_REQUIRED,
  EARLY_ACCESS_REQUIRED_MESSAGE,
  EARLY_ACCESS_STAFF_EMAIL_DOMAIN,
} from "../../../../shared/early-access.js"
import { getSystemDb } from "../db/client.js"
import { accounts, invitations, members, users } from "../db/schema/auth.js"
import { earlyAccessInviteRedemptions } from "../db/schema/early_access_invite_redemptions.js"
import { crmIntakeRecords, recordWaitlistForCrm } from "../domain/crm-intake.js"
import { generateObjectId } from "../lib/id.js"

/*
 * The early-access gate of hosted ctxpipe (CTX-1989). The CRM of the ctxpipe
 * team signs each invite link with Ed25519; the app holds only the public
 * keys, in `EARLY_ACCESS_INVITE_PUBLIC_KEYS`. When that variable is set, a new
 * account needs a valid invite that no account used and no operator revoked, a pending
 * organization invitation for its email, or a staff address of the Google
 * Workspace of the ctxpipe team (CTX-2009). Each other sign-up is refused with
 * `EARLY_ACCESS_REQUIRED` and goes to the CRM as `app-waitlist`. Each user can
 * then also create one organization, but a user who came through an
 * organization invitation cannot create one (CTX-2154). Without the variable
 * (self-host, previews, local) nothing here runs.
 *
 * The token is `v1.<payload>.<sig>`: payload is base64url of the JSON
 * `{"id":"<inviteId>","exp":<unix seconds>}`, sig is base64url of the
 * Ed25519 signature over the ASCII bytes of `v1.<payload>`.
 */

/** The cookie that keeps the invite token from the invite page to the sign-up, also through the OAuth round trip. */
export const INVITE_COOKIE = "ctxpipe_early_access_invite"

const BASE64URL = /^[A-Za-z0-9_-]+$/

/** The signed claims of an invite. The CRM makes each id as a UUID (version 5, in lower case, a new one for each new invite). */
const inviteClaims = z.object({ id: z.uuid(), exp: z.number() })

/**
 * The public keys of `EARLY_ACCESS_INVITE_PUBLIC_KEYS`, or undefined when the
 * gate is off. A key that is not Ed25519 SPKI DER stops the start: a gate with
 * a wrong key would refuse every invite.
 */
export function earlyAccessKeys(env: {
  EARLY_ACCESS_INVITE_PUBLIC_KEYS?: string
}): KeyObject[] | undefined {
  const value = env.EARLY_ACCESS_INVITE_PUBLIC_KEYS?.trim()
  if (!value) return undefined
  return value.split(",").map((entry) => {
    const key = createPublicKey({
      key: Buffer.from(entry.trim(), "base64"),
      format: "der",
      type: "spki",
    })
    if (key.asymmetricKeyType !== "ed25519") {
      throw new Error(
        "EARLY_ACCESS_INVITE_PUBLIC_KEYS: each key must be an Ed25519 public key (base64 SPKI DER)",
      )
    }
    return key
  })
}

export type InviteToken =
  | { ok: true; inviteId: string }
  | { ok: false; reason: "invalid" | "expired" }

/** The invite of a token: its signature checks with one of the keys, and it is not expired. */
export function readInviteToken(
  token: string,
  keys: KeyObject[],
  now = new Date(),
): InviteToken {
  const parts = token.split(".")
  if (parts.length !== 3) return { ok: false, reason: "invalid" }
  const [version, payload = "", signature = ""] = parts
  if (
    version !== "v1" ||
    !BASE64URL.test(payload) ||
    !BASE64URL.test(signature)
  )
    return { ok: false, reason: "invalid" }
  const signatureBytes = Buffer.from(signature, "base64url")
  // An Ed25519 signature has 64 bytes.
  if (signatureBytes.length !== 64) return { ok: false, reason: "invalid" }
  const signed = Buffer.from(`v1.${payload}`, "ascii")
  if (!keys.some((key) => verify(null, signed, key, signatureBytes)))
    return { ok: false, reason: "invalid" }
  let json: unknown
  try {
    json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
  } catch {
    return { ok: false, reason: "invalid" }
  }
  const claims = inviteClaims.safeParse(json)
  if (!claims.success) return { ok: false, reason: "invalid" }
  if (claims.data.exp * 1000 <= now.getTime())
    return { ok: false, reason: "expired" }
  return { ok: true, inviteId: claims.data.id }
}

/** The row of an invite that an account used (`userId`) or an operator revoked (no `userId`). */
async function inviteRedemption(
  inviteId: string,
): Promise<{ userId: string | null } | undefined> {
  const [row] = await getSystemDb()
    .select({ userId: earlyAccessInviteRedemptions.userId })
    .from(earlyAccessInviteRedemptions)
    .where(eq(earlyAccessInviteRedemptions.inviteId, inviteId))
  return row
}

/**
 * Revokes an invite for the operator job `admin.revoke-invite`. Its row takes
 * the place of a redemption, so no sign-up can use the invite after it. It
 * answers false, and changes nothing, when an account used the invite. A
 * second revoke changes nothing. The app does not know the invites that the
 * CRM sent, so it cannot refuse an id that no invite has.
 */
export async function revokeInvite(inviteId: string): Promise<boolean> {
  await getSystemDb()
    .insert(earlyAccessInviteRedemptions)
    .values({ inviteId })
    .onConflictDoNothing()
  return (await inviteRedemption(inviteId))?.userId === null
}

/** The invite of a token that can still make an account: valid, not expired, not used, not revoked. */
async function usableInvite(
  token: string | null | undefined,
  keys: KeyObject[],
): Promise<string | undefined> {
  if (!token) return undefined
  const invite = readInviteToken(token, keys)
  if (!invite.ok || (await inviteRedemption(invite.inviteId))) return undefined
  return invite.inviteId
}

async function hasPendingInvitation(email: string): Promise<boolean> {
  const [row] = await getSystemDb()
    .select({ id: invitations.id })
    .from(invitations)
    .where(
      and(
        sql`lower(${invitations.email}) = lower(${email})`,
        eq(invitations.status, "pending"),
        gt(invitations.expiresAt, new Date()),
      ),
    )
    .limit(1)
  return row !== undefined
}

function refusal(): APIError {
  return new APIError("FORBIDDEN", {
    code: EARLY_ACCESS_REQUIRED,
    message: EARLY_ACCESS_REQUIRED_MESSAGE,
  })
}

/** Adds a refused person to the CRM waitlist, on the deployment that records for the CRM. */
async function addToWaitlist(email: string) {
  if (crmIntakeRecords(process.env)) await recordWaitlistForCrm(email)
}

/**
 * The `hd` claim of the Google ID token of this request: the Workspace domain
 * that manages the account. A personal Google account has none. Better Auth
 * keeps the state for one request only, so nothing goes on the user.
 */
const googleHostedDomain = defineRequestState<string | undefined>(
  () => undefined,
)

/**
 * Google's `mapProfileToUser` while the gate is on. It keeps the `hd` claim
 * for the user hook of the same callback, and changes no field of the user.
 * Better Auth got the ID token from Google in its own code exchange; the `hd`
 * parameter of the sign-in URL is only a hint, and it is not read.
 */
export async function keepGoogleHostedDomain(profile: {
  hd?: string
}): Promise<Record<string, never>> {
  await googleHostedDomain.set(profile.hd)
  return {}
}

/**
 * `databaseHooks.user.create.before`, for every way that makes a user. A staff
 * address (`EARLY_ACCESS_STAFF_EMAIL_DOMAIN`) from the Google callback, that
 * Google verified and that the Workspace of that domain manages, makes the
 * account, and uses no invite. Else a valid, unused invite in the cookie makes
 * the account and is used up: the insert of its redemption, with the id that
 * the user gets, is the one that wins. Else a pending organization invitation
 * for the email lets the user in. Else the hook refuses. The OAuth callback is
 * a page load, so there the refusal sends the browser to the waitlist page;
 * elsewhere it is the error `EARLY_ACCESS_REQUIRED`. The dashboard of Better
 * Auth's infra plugin (`/dash/*`) checks its admin itself and is not gated.
 */
export function earlyAccessUserCreateBefore(keys: KeyObject[]) {
  return async (
    user: { email: string; emailVerified?: boolean },
    ctx: GenericEndpointContext | null,
  ): Promise<{ data: { id: string } } | undefined> => {
    if (ctx?.path?.startsWith("/dash/")) return undefined
    // Only Google, and only an account of the team's Workspace: an email
    // sign-up is not proven at creation, a GitHub or personal Google address
    // can stay verified after its owner leaves, and a Microsoft tenant or
    // Atlassian sets the claims of its own users. Only the callback: there
    // the ID token comes from Better Auth's own code exchange with Google.
    // An ID token that a client sends to `/sign-in/social` needs an invite.
    if (
      user.emailVerified === true &&
      ctx?.path === "/callback/:id" &&
      ctx.params?.id === "google" &&
      (await googleHostedDomain.get()) === EARLY_ACCESS_STAFF_EMAIL_DOMAIN &&
      user.email.toLowerCase().endsWith(`@${EARLY_ACCESS_STAFF_EMAIL_DOMAIN}`)
    )
      return undefined
    const inviteId = await usableInvite(ctx?.getCookie(INVITE_COOKIE), keys)
    if (inviteId) {
      const id = generateObjectId("user")
      const [redeemed] = await getSystemDb()
        .insert(earlyAccessInviteRedemptions)
        .values({ inviteId, userId: id })
        .onConflictDoNothing()
        .returning({ inviteId: earlyAccessInviteRedemptions.inviteId })
      if (redeemed) return { data: { id } }
    }
    if (await hasPendingInvitation(user.email)) return undefined
    await addToWaitlist(user.email)
    if (ctx?.path?.startsWith("/callback/"))
      throw ctx.redirect(
        new URL("/.auth/early-access", ctx.context.baseURL).href,
      )
    throw refusal()
  }
}

/**
 * The before hook of `/sign-up/email`. Better Auth answers a sign-up with an
 * address that has an account as if it were new, so that nobody learns which
 * addresses have one. The user hook runs only for a new address, so this
 * check runs first, for each address: without an invite or an invitation,
 * every sign-up is refused alike. Only an address with no account goes to the
 * waitlist.
 */
export async function guardEmailSignUp(
  ctx: {
    path?: string
    body?: unknown
    getCookie: (name: string) => string | null
  },
  keys: KeyObject[],
): Promise<void> {
  if (ctx.path !== "/sign-up/email") return
  // Better Auth refuses a body without a valid email address itself.
  const body = z.object({ email: z.email() }).safeParse(ctx.body)
  if (!body.success) return
  const { email } = body.data
  if (await usableInvite(ctx.getCookie(INVITE_COOKIE), keys)) return
  if (await hasPendingInvitation(email)) return
  const [existing] = await getSystemDb()
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email.toLowerCase()))
  if (!existing) await addToWaitlist(email)
  throw refusal()
}

/**
 * If the user can create an organization while the gate is on: the user used
 * a CRM invite, has an account from before the gate, or is staff. All other
 * users came through an organization invitation, which any owner can send, so
 * the ctxpipe team did not approve them.
 */
export async function approvedForOrganization(user: {
  id: string
  createdAt: Date
}): Promise<boolean> {
  // The gate was on in hosted production from this time.
  if (user.createdAt < new Date("2026-12-08T09:24:00Z")) return true
  const db = getSystemDb()
  const [redemption] = await db
    .select({ inviteId: earlyAccessInviteRedemptions.inviteId })
    .from(earlyAccessInviteRedemptions)
    .where(eq(earlyAccessInviteRedemptions.userId, user.id))
  if (redemption) return true
  // Staff, with the same proof as at the sign-up, from the ID token of the
  // last Google sign-in. Better Auth got that token from Google. An expired
  // one does not count: a person who left the team keeps the account, but
  // cannot get a new token of the Workspace.
  const googleAccounts = await db
    .select({ idToken: accounts.idToken })
    .from(accounts)
    .where(and(eq(accounts.userId, user.id), eq(accounts.providerId, "google")))
  return googleAccounts.some(({ idToken }) => {
    if (!idToken) return false
    const { exp = 0, hd, email, email_verified } = decodeJwt(idToken)
    return (
      exp * 1000 > Date.now() &&
      hd === EARLY_ACCESS_STAFF_EMAIL_DOMAIN &&
      email_verified === true &&
      typeof email === "string" &&
      email.toLowerCase().endsWith(`@${EARLY_ACCESS_STAFF_EMAIL_DOMAIN}`)
    )
  })
}

/**
 * Refuses a second organization of a user while the gate is on, and each
 * organization of a user whom the ctxpipe team did not approve. It counts the
 * organizations that the user owns: an organization that the user joined by
 * invitation does not count.
 */
export async function guardOrganizationCreate(user: {
  id: string
  createdAt: Date
}): Promise<void> {
  const owned = await getSystemDb().$count(
    members,
    and(
      eq(members.userId, user.id),
      sql`'owner' = any(string_to_array(${members.role}, ','))`,
    ),
  )
  if (owned > 0)
    throw new APIError("FORBIDDEN", {
      code: EARLY_ACCESS_ORGANIZATION_LIMIT,
      message: EARLY_ACCESS_ORGANIZATION_LIMIT_MESSAGE,
    })
  if (await approvedForOrganization(user)) return
  throw new APIError("FORBIDDEN", {
    code: EARLY_ACCESS_ORGANIZATION_APPROVAL,
    message: EARLY_ACCESS_ORGANIZATION_APPROVAL_MESSAGE,
  })
}

/**
 * The answer of the invite page's check, and the cookie that keeps a usable
 * token for the sign-up. An expired, used, revoked or invalid token gets no
 * cookie.
 */
export async function checkInvitePage(
  token: string,
  keys: KeyObject[] | undefined,
  secure: boolean,
): Promise<{ valid: boolean; setCookie?: string }> {
  if (!keys || !(await usableInvite(token, keys))) return { valid: false }
  const attributes = [
    `${INVITE_COOKIE}=${token}`,
    // Better Auth's endpoints are the only ones that read it.
    "Path=/.auth/api/v1/auth",
    "Max-Age=3600",
    "HttpOnly",
    // Lax: the browser sends it on the OAuth provider's redirect back.
    "SameSite=Lax",
    ...(secure ? ["Secure"] : []),
  ]
  return { valid: true, setCookie: attributes.join("; ") }
}
