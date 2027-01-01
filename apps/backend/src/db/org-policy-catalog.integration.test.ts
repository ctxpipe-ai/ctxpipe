import pg from "pg"
import { afterAll, beforeAll, expect, it } from "vitest"

// Imported here so that a change of the policies always selects this test.
import "./provision-job-history-policies.js"
import "./schema/org-rls.js"

/**
 * The tables with an organization column and no policy, each with its reason.
 * Add a table only when code must use it with no organization context. Each
 * other table gets the `org_isolation` policy (ADR-042).
 */
const WITHOUT_POLICY: Record<string, string> = {
  connection_directory:
    "A webhook finds the organization of a connection here, before it has an organization context. It holds no secret (ADR-042).",
  invitation_email_days: "A Better Auth hook counts the invitation emails.",
  invitations:
    "Better Auth: a user reads an invitation before the user is a member (ADR-042).",
  members:
    "Better Auth: it gives the organizations of a user, before one is selected (ADR-042).",
  oauth_grant_organizations:
    "It gives the organizations of one OAuth grant or personal API key, before one is selected. Each query names the grant or the key of the caller (ADR-051).",
  organization_classifications:
    "State of the operator: only operator jobs and the eval hydrate write it, and the console reads it across organizations. No API returns it (ADR-074).",
  organization_deletions:
    "State of the operator: only the job admin.delete-user writes it. A trigger on `members` reads it on an insert.",
  sessions: "Better Auth: the active organization of a session (ADR-042).",
}

/** The tables with policies of their own, and how the catalog prints them. */
const OTHER_POLICIES: Record<string, string[]> = {
  // A Better Auth hook writes it, and a sign-in has no organization. Its own
  // policies let the app role add an event, and not read or change one (ADR-084).
  audit_events: [
    "audit_events_delete PERMISSIVE DELETE {public} using (occurred_at < (now() - '400 days'::interval)) check null",
    "audit_events_insert PERMISSIVE INSERT {public} using null check (occurred_at = now())",
  ],
}

const ORG = "current_setting('app.organization_id'::text, true)"
const NO_ORG = `(COALESCE(${ORG}, ''::text) = ''::text)`

/** The policy that `orgIsolationPolicy` makes (schema/org-rls.ts). */
const orgIsolation = (column: string) => {
  const condition = `(${column} = ${ORG})`
  return `org_isolation PERMISSIVE ALL {public} using ${condition} check ${condition}`
}

/** The policies of `provision-job-history-policies.ts`, without the console's. */
const JOB_HISTORY = [
  `step_attempts PERMISSIVE ALL {public} using (${NO_ORG} OR (EXISTS ( SELECT 1 FROM openworkflow.workflow_runs run WHERE ((run.namespace_id = step_attempts.namespace_id) AND (run.id = step_attempts.workflow_run_id))))) check null`,
  `workflow_runs RESTRICTIVE ALL {public} using (${NO_ORG} OR ((input ->> 'orgId'::text) = ${ORG})) check null`,
]

interface Table {
  name: string
  /** The column that names the organization of a row. */
  column: string
  secured: boolean
  policies: string[]
}

let client: pg.Client
let tables: Table[]

beforeAll(async () => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
  client = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  const found = await client.query<Table>(`
    SELECT c.relname AS name, a.attname AS column, c.relrowsecurity AS secured,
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
  tables = found.rows
})

afterAll(async () => {
  await client?.end()
})

it("each table with an organization column has row-level security with exactly the expected policies", () => {
  // The query finds the tables.
  expect(tables.length).toBeGreaterThan(30)
  const wrong = tables
    .filter(({ name }) => !Object.hasOwn(WITHOUT_POLICY, name))
    .filter(({ name, column, secured, policies }) => {
      const expected = OTHER_POLICIES[name] ?? [orgIsolation(column)]
      // A second permissive policy would let more rows through.
      return !secured || policies.join("\n") !== expected.join("\n")
    })
  expect(wrong).toEqual([])
})

it("each named table is there, and a table that is named without a policy has none", () => {
  const byName = new Map(tables.map((table) => [table.name, table]))
  for (const name of Object.keys(OTHER_POLICIES))
    expect(byName.has(name), name).toBe(true)
  for (const name of Object.keys(WITHOUT_POLICY))
    expect(byName.get(name), name).toMatchObject({
      secured: false,
      policies: [],
    })
})

it("the job history has its policies, with row-level security on", async () => {
  const { rows } = await client.query<{ policy: string; secured: boolean }>(`
    SELECT c.relrowsecurity AS secured,
      regexp_replace(format('%s %s %s %s using %s check %s', p.tablename, p.permissive, p.cmd, p.roles, p.qual, coalesce(p.with_check, 'null')), '\\s+', ' ', 'g') AS policy
    FROM pg_policies p
    JOIN pg_class c ON c.oid = format('%I.%I', p.schemaname, p.tablename)::regclass
    WHERE p.schemaname = 'openworkflow' AND p.policyname = 'org_runs_only'
    ORDER BY p.tablename`)
  expect(rows).toEqual(JOB_HISTORY.map((policy) => ({ policy, secured: true })))
})
