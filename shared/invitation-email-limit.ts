// The daily limit of invitation emails of hosted ctxpipe (CTX-2159). The
// backend enforces it, and the story of the invite dialog shows its message.

/** The invitation emails of one organization in one UTC day. The CRM sends the same number of early-access invites in a day. */
export const INVITATION_EMAILS_PER_DAY = 50

/** The message of an invitation over the limit. */
export const INVITATION_EMAIL_LIMIT_MESSAGE = `Your organization has reached the limit of ${INVITATION_EMAILS_PER_DAY} invitation emails a day. Try again after midnight UTC.`
