import pg from "pg"
import { afterAll, beforeAll, expect, it } from "vitest"

// This import puts the policy in the import graph of this test. The CI job
// "Migrations (fresh schema)" runs the test on each pull request.
import "./schema/org-rls.js"

/**
 * The organization columns (`table.column`) of the tables with no policy, each
 * with its reason. Add one only when code must use the table with no
 * organization context. Each other table gets the `org_isolation` policy
 * (ADR-042).
 */
const WITHOUT_POLICY: Record<string, string> = {
  "connection_directory.org_id":
    "A webhook finds the organization of a connection here, before it has an organization context. It holds no secret (ADR-042).",
  "invitation_email_days.organization_id":
    "A Better Auth hook counts the invitation emails.",
  "invitations.organization_id":
    "Better Auth: a user reads an invitation before the user is a member (ADR-042).",
  "members.organization_id":
    "Better Auth: it gives the organizations of a user, before one is selected (ADR-042).",
  "oauth_grant_organizations.organization_id":
    "It gives the organizations of one OAuth grant or personal API key, before one is selected. Each query names the grant or the key of the caller (ADR-051).",
  "organization_classifications.organization_id":
    "State of the operator: only operator jobs and the eval hydrate write it, and the console reads it across organizations. No API returns it (ADR-074).",
  "organization_deletions.organization_id":
    "State of the operator: only the job admin.delete-user writes it. A trigger on `members` reads it on an insert.",
  "sessions.active_organization_id":
    "Better Auth: the active organization of a session (ADR-042).",
}

/** The tables with policies of their own, and how the catalog prints them. */
const OTHER_POLICIES: Record<string, string[]> = {
  // A Better Auth hook writes it, and a sign-in has no organization. Its own
  // policies let the app role add an event, and not read or change one (ADR-084).
  "audit_events.organization_id": [
    "audit_events_delete PERMISSIVE DELETE {public} using (occurred_at < (now() - '400 days'::interval)) check null",
    "audit_events_insert PERMISSIVE INSERT {public} using null check (occurred_at = now())",
  ],
}

/** The policy that `orgIsolationPolicy` makes (schema/org-rls.ts). */
const orgIsolation = (column: string) => {
  const condition = `(${column} = current_setting('app.organization_id'::text, true))`
  return `org_isolation PERMISSIVE ALL {public} using ${condition} check ${condition}`
}

interface OrgColumn {
  /** `table.column`: a second organization column of a table is a new entry. */
  key: string
  column: string
  /** The table has row-level security on. */
  secured: boolean
  policies: string[]
}

let client: pg.Client
let columns: OrgColumn[]

beforeAll(async () => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
  client = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  const found = await client.query<OrgColumn>(`
    SELECT c.relname || '.' || a.attname AS key, a.attname AS column,
      c.relrowsecurity AS secured,
      ARRAY(
        SELECT format('%s %s %s %s using %s check %s', p.policyname, p.permissive, p.cmd, p.roles, coalesce(p.qual, 'null'), coalesce(p.with_check, 'null'))
        FROM pg_policies p
        WHERE p.schemaname = n.nspname AND p.tablename = c.relname
        ORDER BY p.policyname
      ) AS policies
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND NOT a.attisdropped
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      AND a.attname ~ '(^|_)org(anization)?_id$'
    ORDER BY 1`)
  columns = found.rows
})

afterAll(async () => {
  await client?.end()
})

it("each table with an organization column has row-level security with exactly the expected policies", () => {
  // The query finds the tables.
  expect(columns.length).toBeGreaterThan(30)
  for (const { key, column, secured, policies } of columns) {
    if (Object.hasOwn(WITHOUT_POLICY, key)) continue
    // A second permissive policy would let more rows through.
    expect.soft({ secured, policies }, key).toEqual({
      secured: true,
      policies: OTHER_POLICIES[key] ?? [orgIsolation(column)],
    })
  }
})

it("each named table is there, and a table that is named without a policy has none", () => {
  const byKey = new Map(columns.map((found) => [found.key, found]))
  for (const key of Object.keys(OTHER_POLICIES))
    expect.soft(byKey.has(key), key).toBe(true)
  for (const [key, reason] of Object.entries(WITHOUT_POLICY))
    expect
      .soft(byKey.get(key), `${key}: ${reason}`)
      .toMatchObject({ secured: false, policies: [] })
})
