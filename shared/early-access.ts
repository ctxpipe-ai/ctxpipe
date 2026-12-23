/*
 * The texts of the early-access gate of hosted ctxpipe (CTX-1989), shared by
 * the backend (`apps/backend/src/auth/early-access.ts`) and the UI, so that
 * the UI can know a refusal by its text.
 */

/** The error code of a sign-up that the gate refuses. */
export const EARLY_ACCESS_REQUIRED = "EARLY_ACCESS_REQUIRED"

/** The message of a refused sign-up. */
export const EARLY_ACCESS_REQUIRED_MESSAGE =
  "ctxpipe is in early access. You are on the waitlist, and we will email you an invite."

/** The error code when a user who owns an organization creates another one. */
export const EARLY_ACCESS_ORGANIZATION_LIMIT = "EARLY_ACCESS_ORGANIZATION_LIMIT"

/** The message when a user who owns an organization creates another one. */
export const EARLY_ACCESS_ORGANIZATION_LIMIT_MESSAGE =
  "While we're in early access, each account can create one organization. Contact us if you need another."

/** The error code when a user whom the ctxpipe team did not approve creates an organization. */
export const EARLY_ACCESS_ORGANIZATION_APPROVAL =
  "EARLY_ACCESS_ORGANIZATION_APPROVAL"

/** What a user whom the ctxpipe team did not approve can do. */
export const EARLY_ACCESS_JOIN_ONLY =
  "While we're in early access, your account can join organizations but not create one."

/** The message when a user whom the ctxpipe team did not approve creates an organization. */
export const EARLY_ACCESS_ORGANIZATION_APPROVAL_MESSAGE = `${EARLY_ACCESS_JOIN_ONLY} Contact us if you need your own.`

/** The address that a person writes to for a new invite or another organization. */
export const EARLY_ACCESS_CONTACT_EMAIL = "tom@ctxpipe.ai"

/**
 * The email domain of the ctxpipe team. A new Google account of the team's
 * Workspace (`hd` claim) with an address of this domain needs no invite
 * (CTX-2009).
 */
export const EARLY_ACCESS_STAFF_EMAIL_DOMAIN = "ctxpipe.ai"
