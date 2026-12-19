/*
 * The reporting classification of users and organizations (ADR-074
 * decision 7): `customer`, `internal` or `test`. The reports of the operator
 * console count only `customer` accounts. A user and an organization each
 * have their own classification: neither follows the other. The
 * classification changes no sign-in, membership, permission or bill.
 *
 * This module holds only the SQL of the rule, so that migrate can build the
 * console views from it without the app's database client. The writes are
 * in `models/account-classifications.ts`.
 */

/**
 * The domain of `users.email`, as the operator console reads it (factory
 * `machines/console/app/cohorts.mts`): the text after the last `@`, in lower
 * case, with no dot at the end.
 */
const emailDomain = String.raw`regexp_replace(lower(substring(users.email from '[^@]*$')), '\.$', '')`

/**
 * SQL of the effective classification of a user: the override, else the
 * classification of the domain of the email, with the rule of the operator
 * console (factory `machines/console/app/cohorts.mts`):
 * - `ctxpipe.ai` exactly: `internal`.
 * - `agents.ctxpipe.dev` exactly, and the domains reserved for tests
 *   (RFC 2606, RFC 6761): `example.com`, `example.net` and `example.org`
 *   with their subdomains, and the top-level domains `test`, `example`,
 *   `invalid` and `localhost`: `test`.
 * - Each other domain: `customer`.
 *
 * The rule reads the email at each read, so each user has a classification
 * with no row: a new user, a user of an earlier release, and a user whose
 * email changed. The expression reads `users.email` and
 * `user_classifications.override`, so join `user_classifications` to `users`
 * with a LEFT JOIN on `user_id`. With Drizzle:
 *
 *   db.select({ classification: sql<AccountClassification>`${sql.raw(effectiveUserClassificationSql)}` })
 *     .from(users)
 *     .leftJoin(userClassifications, eq(userClassifications.userId, users.id))
 *
 * The view `console_read.users` uses it (`db/provision-console-role.ts`).
 */
export const effectiveUserClassificationSql = String.raw`coalesce(user_classifications.override, CASE WHEN ${emailDomain} = 'ctxpipe.ai' THEN 'internal' WHEN ${emailDomain} = 'agents.ctxpipe.dev' OR ${emailDomain} ~ '(^|\.)(example\.(com|net|org)|test|example|invalid|localhost)$' THEN 'test' ELSE 'customer' END)`

/**
 * SQL of the effective classification of an organization: the override,
 * else `test` for a benchmark organization, else `customer`. It reads
 * `organization_classifications` of a LEFT JOIN on `organization_id`. The
 * members and the name of the organization do not change it: a name can
 * change, and a member can be in other organizations.
 */
export const effectiveOrganizationClassificationSql = `coalesce(organization_classifications.override, CASE WHEN organization_classifications.benchmark THEN 'test' ELSE 'customer' END)`
