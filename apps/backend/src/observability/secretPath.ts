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
 * - `/drive/v3/files/:id` — the outgoing calls to Google Drive. The id opens a
 *   file that its owner shares by link.
 * - `dev.azure.com/:organization/:project/_apis` — the outgoing calls to Azure
 *   DevOps. The names are those of a customer.
 * - `/v1.0/teams/…` and `/v3/conversations/…` — the outgoing calls to
 *   Microsoft Teams. The ids name a team and a thread of a customer.
 * - `login.microsoftonline.com/:tenant/oauth2/v2.0` — the token requests to
 *   Microsoft Entra ID. The id names a customer.
 * - GitHub and Buildkite webhook `/:connectionId` is an id, not the HMAC
 *   secret.
 * - Forge, Slack, Linear, Notion, and PagerDuty webhook URLs have no secret
 *   segment. Invitation acceptance emails use query params. No share-link
 *   route puts a secret in the path.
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
  {
    pattern: /\/drive\/v3\/files\/[^/?#]+/g,
    replacement: "/drive/v3/files/{file}",
  },
  {
    pattern: /^(https?:\/\/[^/?#]+)?\/[^/?#]+(?:\/[^/?#]+)?(?=\/_apis\/)/g,
    replacement: "$1/{organization}",
  },
  {
    pattern: /\/_apis\/projects\/[^/?#]+/g,
    replacement: "/_apis/projects/{project}",
  },
  {
    pattern: /(\/v1\.0\/teams|\/v3\/conversations)\/[^?#]+/g,
    replacement: "$1/{item}",
  },
  {
    pattern: /^(https?:\/\/[^/?#]+)?\/[^/?#]+(?=\/oauth2\/v2\.0\/)/g,
    replacement: "$1/{tenant}",
  },
  // The port bridge of a nitro session: a 48-hex token picks a sandbox port.
  {
    pattern: /\/[0-9a-f]{48}(?=[/?#]|$)/g,
    replacement: "/{bridge-token}",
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
