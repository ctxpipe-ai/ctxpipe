/**
 * Better Auth and app routes that put a credential in the path.
 * Query strings are stripped by evlog redact patterns in `logger.ts`.
 * Wide-event walks live there too (`initLogger({ redact })`).
 *
 * Audited (Better Auth plugins in use + backend routes):
 * - `reset-password/:token` — credential (email link).
 * - `/.auth/api/v1/public/invitations/:invitationId` — unauthenticated
 *   capability; the id returns the invitee's email.
 * - `/invite/:token` — the early-access invite of the CRM (CTX-1989): a
 *   signed token that makes one account until someone uses it.
 * - The port bridge of a nitro session (`http://127.0.0.1:<port>/<token>/…`)
 *   — the token picks a sandbox port (`nitro-session-handle.ts`).
 * - verify-email, magic link, device/OAuth/MCP — token is a query param or
 *   body, not a path segment. Magic link is not enabled.
 * - `/callback/:id` is the provider name. OAuth client ids are public.
 * - GitHub and Buildkite webhook `/:connectionId` is an id, not the HMAC
 *   secret.
 * - Forge, Slack, Linear, Notion, and PagerDuty webhook URLs have no secret
 *   segment. Invitation acceptance emails use query params. No share-link
 *   route puts a secret in the path.
 * - The Jira API: the path names the site, the project, and the issue of a
 *   customer. They are no credentials, but the telemetry does not need them.
 */
const SECRET_PATH_RULES: { pattern: RegExp; replacement: string }[] = [
  {
    pattern: /\/reset-password\/[^/?#]+/g,
    replacement: "/reset-password/{token}",
  },
  {
    pattern: /\/public\/invitations\/[^/?#]+/g,
    replacement: "/public/invitations/{invitation}",
  },
  {
    pattern: /\/invite\/[^/?#]+/g,
    replacement: "/invite/{token}",
  },
  // The port bridge of a nitro session: a 48-hex token picks a sandbox port.
  {
    pattern: /\/[0-9a-f]{48}(?=[/?#]|$)/g,
    replacement: "/{bridge-token}",
  },
  {
    pattern: /\/ex\/jira\/[^/?#]+/g,
    replacement: "/ex/jira/{site}",
  },
  {
    pattern:
      /\/rest\/api\/3\/(project|issue|attachment\/content)\/(?!(?:search|bulkfetch)(?:[/?#]|$))[^/?#]+/g,
    replacement: "/rest/api/3/$1/{id}",
  },
]

/** Span and client URL helper. Log bodies use evlog patterns instead. */
export function redactSecretPath(value: string): string {
  let next = value
  for (const rule of SECRET_PATH_RULES) {
    rule.pattern.lastIndex = 0
    next = next.replace(rule.pattern, rule.replacement)
  }
  return next
}
