# ADR-084: An audit log of sign-ins, memberships, roles and API keys in Postgres

**Status:** Proposed | **Date:** 2026-12-30 | **Tags:** auth, security, database

## Context

An audit log answers who did what, when, and with which result, for a set period and after the user or the organization is gone. The records that the product already has serve other purposes:

- Better Auth's tables (`sessions`, `members`, `invitations`, `apikeys`) hold the current state. A sign-out, a removal or a delete removes the row.
- `user_last_sign_in` holds only the last sign-in.
- The telemetry holds an event for each API key action (`auth/api-key-events.ts`) for a short time, for the search of a fault.
- The restricted `admin.*` runs and the operator console record the actions of operators ([ADR-074](ADR-074-operator-jobs-and-the-console-database-role.md)).

## Decision

1. **One table, `audit_events`.** An event holds the user who acted, the action, the time, the organization, the outcome (`success` or `failure`), the id of the user, key or organization that changed, and the role of a changed member or invitation. It holds ids and fixed values only: no name, email, address, key, token or request. An invitation event has no id of the invitation, because that id gives the email of the invited person to anyone.
2. **The events.** `sign_in`, `organization.create` and `.delete`, `invitation.send` (a new invitation or one that is sent again), `.accept`, `.reject` and `.cancel`, `member.set_role`, `.remove` and `.leave`, `api_key.create`, `.update`, `.delete` and `.organizations.set`. The actions of operators stay in their own record and are not copied.
3. **Better Auth hooks write it** (`apps/backend/src/auth/audit-events.ts`), after the action. The hook runs after the two-factor plugin, so a password alone is not a sign-in. A failed write logs an error and does not fail the action.
4. **A refused action is an event too**, when the user is known. It names the organization only when the user is a member of it, so nobody can write into the log of another organization. The organization is the one that Better Auth uses: of the invitation or the key where the request names one, else of the request. A refused sign-in is an event only for an account that exists: a wrong password, second factor or passkey, or a banned user. A failure at a social provider names no account, so it is no event. The answer to a wrong password does not wait for the write, so its time does not show if the account exists.
5. **Kept for 400 days**: a period of 12 months, and time to read it. The worker deletes older events once an hour.
6. **The app role can only add.** Row-level security lets `ctxpipe_app` insert an event, read the events of the organization of the transaction, and delete an event that is older than 400 days. No policy permits an update. The retention job deletes with no condition, as `ctxpipe_app`, and the policy limits it to the expired events. A condition would need a policy that lets each organization read the expired events of the others. The table has no foreign key, so an event stays when its user or organization is deleted.
7. **Who can read it.** The operator console, through the view `console_read.audit_events`. No API of the product returns the events. A sign-in and a personal API key belong to no organization, so their events have none.

## Consequences

- A read for the owners and admins of an organization can use the same table: the policy already gives an organization only its own events.
- An event holds the id of a deleted user until it expires. The id alone names nobody after the delete.
- A new way to change a membership, a role or a key adds its action to the log.

## Alternatives considered

- **Keep the telemetry longer.** Rejected: a sampler or a failed export can drop an event, and its events hold more than the log needs.
- **Database triggers.** Rejected: a trigger does not know who acted, and it does not see a refused action.
