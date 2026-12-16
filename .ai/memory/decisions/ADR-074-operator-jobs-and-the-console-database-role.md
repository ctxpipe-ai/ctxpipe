# ADR-074: Operator jobs run in the worker; the console role only enqueues them

**Status:** Proposed | **Date:** 2026-11-25 | **Tags:** auth, security, database, openworkflow

## Context

The operators of hosted ctxpipe need to ban a user, end the sessions of a user, change or remove a member, and delete an organization. A separate operator console does this ([CTX-1620](https://linear.app/ctxpipe/issue/CTX-1620)). Better Auth's admin plugin has these actions, but it adds admin routes to the production app, and a user with an admin role could call them. The console must not get the rights of the app role either: the app role can read and change every table.

## Decision

1. **The worker does the change.** Each action is an OpenWorkflow workflow named `admin.*` (`apps/backend/src/openworkflow/workflows/admin.ts`): `admin.ban-user`, `admin.unban-user`, `admin.revoke-sessions`, `admin.remove-member`, `admin.set-member-role`, `admin.delete-organization`, `admin.delete-user` ([CTX-1990](https://linear.app/ctxpipe/issue/CTX-1990)), `admin.set-org-feature` ([CTX-1646](https://linear.app/ctxpipe/issue/CTX-1646): the fast path to `off` of [ADR-069](ADR-069-knowledge-plane-evals-and-rollout.md) decision 9). The input names the request (`requestId`, also the idempotency key), who asked (`requestedBy`) and who approved (`approvedBy`). The body checks the input with its schema, because the worker does not check the input of a run that another client enqueued. The output and the logs hold ids only. One exception: the audit entry `org_features.set` of `admin.set-org-feature` names who asked and who approved (operator emails, or an agent host and run URL), as ADR-069 decision 9 requires.
2. **The console role only enqueues.** Migrate makes the role `ctxpipe_console` (LOGIN, no password, `rds_iam` where that role exists), after the OpenWorkflow migrations (`apps/backend/src/db/provision-console-role.ts`). It gets:
   - INSERT and SELECT on `openworkflow.workflow_runs`, limited by row-level security to rows with `workflow_name LIKE 'admin.%'`, and on INSERT to a new run (`pending`, no attempt, no worker, no parent). No UPDATE, no DELETE, no other OpenWorkflow table: OpenWorkflow's enqueue needs only an advisory lock, a SELECT by idempotency key and `INSERT ... RETURNING *`.
   - The views of `console_read` (`users`, `organizations`, `members`, `invitations`, `sessions`, `user_places`, `milestones`, `organization_model_costs`), with no secret column. A view reads with the rights of its owner, so the role has no right on the tables. `user_places` ([CTX-1998](https://linear.app/ctxpipe/issue/CTX-1998)) is the place of each user's last sign-in (`user_last_sign_in`): the country, the city and the coordinates rounded to 0.1 degree, from Cloudflare's headers only. It is a separate view, so a read of a user (`users`, `sessions`) gives no place. `milestones` ([CTX-1999](https://linear.app/ctxpipe/issue/CTX-1999)) is the milestone rows of the CRM outbox (`user_id`, `milestone`, `occurred_at`), never their `payload`. `organization_model_costs` ([CTX-2153](https://linear.app/ctxpipe/issue/CTX-2153)) is the model cost of each organization in USD, for each hour and stage (decision 6).
   - The schema `console` for its own state, owned by it. The app role has no right on it.
   One policy, for every role, does this: it names no role, so a dump and restore of the database needs no role. Every role but the console keeps every row, so the app role works as before. The table owner (migrate) is not subject to the policy, so RLS is not forced.
3. **A ban uses the admin plugin's fields, not the plugin.** `users.banned`, `ban_reason` and `ban_expires` have the plugin's names. `apps/backend/src/auth/ban.ts` does the plugin's part: a session-create hook refuses a banned user (all sign-in methods, and a device login, make a session) and clears a ban that ended, only when no new ban replaced it. The ban job, in one transaction with the flag:
   - deletes the sessions,
   - disables the personal API keys and the organization API keys that the user made (`org_api_key_creators` records the maker of each new organization key),
   - revokes the OAuth access and refresh tokens, clears the tokens that a social provider gave at sign-in (not the password), and denies the approved device logins,
   - writes a cutoff time (`user_token_cutoffs`): no row can revoke a JWT access token, so a JWT issued before the ban stays refused after an unban.
   The ban locks the user row, and a session-create after hook ends a session that a sign-in inserted after the ban committed.
   The OAuth token endpoint revokes the tokens that it gave a banned user and refuses, because a refresh can insert its new token after the ban.
   `withAuth.ts` refuses a banned user for each credential on each request, also an organization key of a banned maker. Better Auth's `/oauth2/userinfo` and `/oauth2/introspect` refuse a banned user and an older JWT. A chat WebSocket checks its session, the ban and the membership before each turn, because a socket stays open after a sign-out, a ban or a removal.
4. **Member jobs keep the organization plugin's rules.** An organization always keeps an owner. The removal of a member also disables the organization API keys of that organization that the member made. The delete runs the organization's `beforeDeleteOrganization` purge, then the plugin's own delete.
   The delete of a user (`apps/backend/src/domain/user-admin.ts`) has these steps:
   1. The fence, in one transaction. It refuses the only owner of an organization that has other members. Then it changes nothing: make another member an owner first. It bans the user. It writes a row in `organization_deletions` for each organization where the user is the only member.
   2. The trigger `refuse_member_of_deleted_organization` refuses a new member of an organization with such a row. Both the trigger and the fence lock the organization row, so a join commits before the fence reads the members, or the trigger refuses it.
   3. The job deletes each of these organizations, as the delete of an organization does.
   4. The job deletes the workspace preferences of the user in each organization of the user. The ban stops the user from joining an organization, so a run after a crash finds the same organizations or fewer.
   5. In one transaction that locks the user row, the job deletes the rows that no foreign key holds. These are the personal API keys, the organization API keys that the user made, the device logins, and the invitations to the email of the user, of each status. Then it deletes the user row. Its foreign keys delete the sessions, the accounts, the memberships, the passkeys and the OAuth tokens.

   A refusal after the fence leaves the user banned. A shared organization stays with its conversations, and a conversation keeps the ID of the user. The OAuth hooks refuse a JWT access token of a deleted user, as they refuse one of a banned user. This includes `/oauth2/introspect`.
5. **Self-host gets the role too.** Migrate is the same for every deployment, and an env toggle for it is not allowed. A role with no password cannot sign in with a password, so the role does nothing where no console runs. A migrate role that may not create roles skips the step with a warning.
6. **The model cost of each organization is in Postgres** ([CTX-2153](https://linear.app/ctxpipe/issue/CTX-2153), 2026-12-16). The table `organization_model_costs` has one row for each organization, hour and stage.
   - The traces already hold each cost, but they expire, and the console would need a secret and a network path to read them. The table keeps the history, and the console reads it as it reads all else.
   - One span processor (`apps/backend/src/observability/model-cost-spans.ts`) adds the cost of each ended model call span. It reads the attributes that HyperDX reads, so the two totals agree, and a new kind of model call counts with no change. A write at each call site would miss the next call site.
   - The processor adds in memory only. A timer writes the sums each minute, and the process writes them when it stops (`apps/backend/src/domain/model-cost-writer.ts`). Thus a slow or failed write never delays or fails a model call. A crash loses the costs of at most one minute.
   - The row is for an hour, not a day: the console shows days of its own time zone, and it compares the last 24 hours with a limit. A row for a UTC day can do neither.
   - It holds no user. Ingestion and embeddings, almost all of the cost, run for the organization.

## Consequences

- No admin route exists in the app. A leaked console credential can only queue `admin.*` jobs and read the views.
- An organization API key made before `org_api_key_creators` has no known maker. `admin.ban-user` and `admin.remove-member` disable such keys only with `disableUnattributedOrgApiKeys: true` (of each organization of the user, or of the one organization), because the key can be another member's.
- An unban does not enable the disabled API keys again, and does not bring back revoked OAuth tokens: the user signs in and makes new ones.
- A new `admin.*` workflow is a new right of the console role. Review it as such.
