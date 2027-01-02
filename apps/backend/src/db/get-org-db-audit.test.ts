import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import ts from "typescript"
import { describe, expect, it } from "vitest"

const SRC = fileURLToPath(new URL("..", import.meta.url))

/** Production modules allowed to call getOrgDb() without wrapping themselves. */
const ALLOWLIST = new Set(["db/client.ts", "db/org-sql.ts"])

/**
 * The functions with a query of the job history that does not show the
 * transaction of an organization: how many times each names a table or
 * calls a piece of its SQL, and the reason. So a new query in one of them fails the test too. A
 * request or a tool never needs one: read in `withOrgDbContext`, where the
 * policy `org_runs_only` applies.
 */
const JOB_READS_WITHOUT_ORG: Record<string, [number, string]> = {
  "domain/codesearchCheckoutGc.ts:listLiveShas": [
    1,
    "the hourly clean-up of the checkouts of all organizations",
  ],
  "domain/codesearchCheckoutGc.ts:liveShasQuery": [
    2,
    "a part of a query: the hourly clean-up of all checkouts lists with it, and each delete runs in the organization's transaction",
  ],
  "domain/deleted-organization.ts:cutAccessOfDeletedOrg": [
    1,
    "a workflow step: it names the organization in the query",
  ],
  "domain/deleted-organization.ts:deleteRowsOfDeletedOrg": [
    2,
    "a workflow step: it names the organization in the query, and deletes by the ids that it found",
  ],
  "domain/deleted-organization.ts:deletedOrgsWithRows": [
    1,
    "the migrate step: it looks for organizations that are deleted",
  ],
  "domain/deleted-runs.ts:deleteRunsNaming": [
    3,
    "a part of a query: each statement runs in the organization's transaction",
  ],
  "domain/ingestion/ingest-since.ts:findIngestBase": [
    3,
    "a workflow step: it names the organization in the query",
  ],
  "domain/ingestion/ingest-spend.ts:ingestionRunSpend": [
    2,
    "a workflow step asks for a run by the id that it started or runs in",
  ],
  "domain/ingestion/ingest-spend.ts:ingestionRunTree": [
    3,
    "a part of a query: `ingestionRunSpend` and `activeIngestionRunTree` run it",
  ],
  "domain/ingestion/publish-turn.ts:ingestPublishTurn": [
    2,
    "a workflow step: it names the organization in the query",
  ],
  "domain/upgrades/reingest.ts:ingestionRunState": [
    1,
    "a workflow step asks for a run by the id that it started or runs in",
  ],
  "domain/upgrades/reingest.ts:reingestTurn": [
    1,
    "a workflow step: it names the organization in the query",
  ],
  "domain/upgrades/stop-orphans.ts:stopOrphanedReingestRuns": [
    3,
    "the worker's upkeep of all runs",
  ],
  "domain/workspaces/merge-lease.ts:firstWaiter": [
    1,
    "the caller gives the organization's transaction",
  ],
  "domain/workspaces/merge-lease.ts:openRun": [
    1,
    "a part of a query: each caller runs it in the organization's transaction",
  ],
  "models/encrypt-stored-connection-secrets.ts:encryptStoredConnectionSecrets":
    [2, "at startup, for all rows"],
  "models/repositories.ts:setRepositoryIndexingStep": [
    1,
    "it builds the condition first, and `getOrgDb()` runs it",
  ],
  "models/repository-ingestion-owners.ts:projectRepositoryIngestionOwners": [
    2,
    "the caller gives the organization's transaction",
  ],
  "models/repository-ingestion-requests.ts:nativeOwner": [
    1,
    "the caller gives the organization's transaction",
  ],
  "models/repository-ingestion-requests.ts:repositoryIngestionWriteCondition": [
    1,
    "a part of a query: each caller runs it in the organization's transaction",
  ],
  "models/workspace-sources.ts:hasDailySourcesSyncRun": [
    1,
    "the daily job of all organizations: its input names none",
  ],
  "models/workspace-write-jobs.ts:nativeWriteJobOwnerId": [
    2,
    "a part of a query: each caller runs it in the organization's transaction",
  ],
  "openworkflow/crash-loop.ts:markAttemptsFailed": [
    1,
    "a workflow step asks for a run by the id that it started or runs in",
  ],
  "openworkflow/crash-loop.ts:runningStepAttempts": [
    1,
    "a workflow step asks for a run by the id that it started or runs in",
  ],
  "openworkflow/execution-lease.ts:openWorkflowExecution": [
    1,
    "a workflow step asks for a run by the id that it started or runs in",
  ],
  "openworkflow/queue-depth.ts:openWorkflowQueueDepth": [
    1,
    "a count of the queue, with no content",
  ],
  "openworkflow/run-ended.ts:whileWorkflowRunActive": [
    1,
    "a workflow step asks for a run by the id that it started or runs in",
  ],
  "openworkflow/run-ended.ts:workflowRunEnded": [
    1,
    "only whether a run ended, by an id that the caller read in the organization's transaction or runs in",
  ],
  "openworkflow/wake-parked-parents.ts:wakeParkedParents": [
    3,
    "the worker's upkeep of all runs",
  ],
  "openworkflow/workflows/codesearch-checkout-gc.ts:deleteRunsWithRebuildList":
    [2, "the migrate step: the runs of this job name no organization"],
  "openworkflow/workflows/knowledge-purge.ts:cancelQueuedPurges": [
    1,
    "a workflow step: it names the organization in the query",
  ],
  "openworkflow/workflows/knowledge-purge.ts:orgPurgeQueued": [
    1,
    "a workflow step: it names the organization in the query",
  ],
  "openworkflow/workflows/knowledge-purge.ts:purgeWait": [
    1,
    "a workflow step: it names the organization in the query",
  ],
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) walk(full, out)
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts"))
      out.push(full)
  }
  return out
}

/** The functions that give a piece of job history SQL: each call of one is a read. */
const JOB_SQL_PIECES = new Set([
  "liveShasQuery",
  "ingestionRunTree",
  "openRun",
  "nativeWriteJobOwnerId",
  "repositoryIngestionWriteCondition",
])

/** These name the job history as the table owner, or serve no request. */
const JOB_HISTORY_OWNERS = new Set([
  "db/backfill-connector-content-admissions.ts",
  "db/backfill-repository-ingestion-requests.ts",
  "db/clear-retired-write-step-outputs.ts",
  "db/copy-database.ts",
  "db/provision-console-role.ts",
  "db/provision-job-history-policies.ts",
  "db/upgrade-from-release.upgrade.ts",
])

const JOB_TABLE =
  /"?openworkflow"?\."?(?:workflow_runs|step_attempts|workflow_signals|workflow_schedules)\b/g

/**
 * Whether the SQL text runs in the transaction of an organization: the nearest
 * call around it is a method of `getOrgDb()` (also through a local constant), or
 * of the parameter that `withOrgDbContext` gives to its handler.
 */
function runsInOrg(sqlText: ts.Node): boolean {
  for (let node = sqlText; node.parent; node = node.parent) {
    const call = node.parent
    if (
      !ts.isCallExpression(call) ||
      !ts.isPropertyAccessExpression(call.expression)
    )
      continue
    let client: ts.Expression = call.expression
    while (
      ts.isPropertyAccessExpression(client) ||
      (ts.isCallExpression(client) &&
        ts.isPropertyAccessExpression(client.expression))
    )
      client = client.expression
    // A helper of the SQL itself, for example `sql.join(...)`.
    if (ts.isIdentifier(client) && client.text === "sql") continue
    if (ts.isCallExpression(client))
      return client.expression.getText() === "getOrgDb"
    const name = client.getText()
    for (let at: ts.Node = call; at.parent; at = at.parent) {
      const local =
        ts.isBlock(at) &&
        at.statements
          .filter(ts.isVariableStatement)
          .flatMap((statement) => [...statement.declarationList.declarations])
          .find((declaration) => declaration.name.getText() === name)
      if (local) return local.initializer?.getText() === "getOrgDb()"
      if (
        (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) &&
        at.parameters.some((parameter) => parameter.name.getText() === name)
      )
        return (
          ts.isCallExpression(at.parent) &&
          at.parent.expression.getText() === "withOrgDbContext"
        )
    }
    return false
  }
  return false
}

/** Each top-level declaration that reads the job history outside an organization's transaction. */
function jobReadsWithoutOrg(source: string): [name: string, reads: number][] {
  const file = ts.createSourceFile(
    "source.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  )
  const found = new Map<string, number>()
  for (const statement of file.statements) {
    const declared = ts.isVariableStatement(statement)
      ? statement.declarationList.declarations[0]?.name
      : (statement as { name?: ts.Node }).name
    const name = declared?.getText() ?? "?"
    const visit = (node: ts.Node) => {
      // The whole literal, with the SQL between its values.
      if (ts.isTemplateLiteral(node) || ts.isStringLiteral(node)) {
        const texts = ts.isTemplateExpression(node)
          ? [
              node.head.text,
              ...node.templateSpans.map((span) => span.literal.text),
            ]
          : [node.text]
        const reads = texts.join(" ").match(JOB_TABLE)?.length ?? 0
        if (reads > 0 && !runsInOrg(node))
          found.set(name, (found.get(name) ?? 0) + reads)
      }
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        JOB_SQL_PIECES.has(node.expression.text) &&
        !runsInOrg(node)
      )
        found.set(name, (found.get(name) ?? 0) + 1)
      ts.forEachChild(node, visit)
    }
    visit(statement)
  }
  return [...found]
}

describe("getOrgDb ambient-context audit", () => {
  it("every production getOrgDb() site is wrapped or allowlisted", () => {
    const files = walk(SRC)
    const violations: string[] = []
    for (const file of files) {
      const rel = relative(SRC, file)
      const text = readFileSync(file, "utf8")
      if (!text.includes("getOrgDb()")) continue
      if (ALLOWLIST.has(rel)) continue
      const wrapped =
        text.includes("withAmbientOrgDb") ||
        text.includes("withOrgDbContext") ||
        text.includes("orgSql") ||
        text.includes("withSandboxInstanceDb")
      if (!wrapped) violations.push(rel)
    }
    expect(violations).toEqual([])
  })

  it("getSystemDb does not query tenant tables except the migrate-role allowlist", () => {
    const tenantTables =
      "connections|repositories|objects|claims|claimEvidence|workspaces|workspaceWriteJobs|workspaceSandboxInstances|workspaceKnowledgeUnits|workspaceRepositoryCommits|workspaceCommitProjections|orgMemberPreferences|conversationMessages|conversations|confluenceSpaces|confluenceSyncTargets|orgOnboarding|repositoryCheckouts"
    const tenantFrom = new RegExp(
      `(?:\\.from\\(\\s*(?:${tenantTables})\\s*\\)|\\.(?:insert|update|delete)\\(\\s*(?:${tenantTables})\\s*\\)|\\.query\\.(?:${tenantTables}))`,
    )
    const allowlist = new Set(["db/client.ts"])
    const files = walk(SRC)
    const violations: string[] = []
    for (const file of files) {
      const rel = relative(SRC, file)
      if (allowlist.has(rel)) continue
      const text = readFileSync(file, "utf8")
      if (!text.includes("getSystemDb")) continue
      const starts: number[] = []
      const startRe = /(?:^|\n)(?:export\s+)?(?:async\s+)?function\s+\w+/g
      for (;;) {
        const match = startRe.exec(text)
        if (!match) break
        starts.push(match.index)
      }
      if (starts.length === 0) continue
      starts.push(text.length)
      for (let i = 0; i < starts.length - 1; i++) {
        const body = text.slice(starts[i], starts[i + 1])
        if (!body.includes("getSystemDb")) continue
        const fromRe = new RegExp(tenantFrom.source, "g")
        for (;;) {
          const fromMatch = fromRe.exec(body)
          if (!fromMatch) break
          const before = body.slice(0, fromMatch.index)
          const lastSystem = before.lastIndexOf("getSystemDb")
          const lastOrg = Math.max(
            before.lastIndexOf("getOrgDb"),
            before.lastIndexOf("withOrgDbContext"),
          )
          if (lastSystem >= 0 && lastSystem > lastOrg) {
            violations.push(`${rel}:${i + 1}`)
            break
          }
        }
      }
    }
    expect(violations).toEqual([])
  })

  it("persistWriteStatus and sandbox instance lookups include orgId predicates", () => {
    const workspaces = readFileSync(join(SRC, "models/workspaces.ts"), "utf8")
    const sandboxes = readFileSync(
      join(SRC, "models/workspace-sandboxes.ts"),
      "utf8",
    )
    expect(workspaces).toContain("eq(workspaces.orgId, orgId)")
    expect(workspaces).toMatch(
      /persistWriteStatus[\s\S]*eq\(workspaces\.orgId, orgId\)/,
    )
    for (const name of [
      "heartbeatSandboxInstance",
      "getSandboxInstance",
      "deleteSandboxInstance",
    ] as const) {
      const start = sandboxes.indexOf(`export async function ${name}`)
      if (start < 0) throw new Error(`missing ${name}`)
      const next = sandboxes.indexOf("\nexport async function ", start + 1)
      const body =
        next < 0 ? sandboxes.slice(start) : sandboxes.slice(start, next)
      expect(body).toContain("eq(workspaceSandboxInstances.orgId, scopedOrgId)")
    }
  })

  it("each query of the job history runs in the transaction of an organization, or says why not", () => {
    const found: Record<string, number> = {}
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file)
      if (/^(?:scripts|test)\//.test(rel) || JOB_HISTORY_OWNERS.has(rel))
        continue
      const text = readFileSync(file, "utf8")
      if (!text.includes("openworkflow")) continue
      for (const [name, reads] of jobReadsWithoutOrg(text))
        found[`${rel}:${name}`] = reads
    }
    // Equal, not a subset: an entry with no query goes away too.
    expect(found).toEqual(
      Object.fromEntries(
        Object.entries(JOB_READS_WITHOUT_ORG).map(([name, [reads]]) => [
          name,
          reads,
        ]),
      ),
    )
  })

  it.each([
    "openworkflow.workflow_runs",
    "openworkflow.step_attempts",
    '"openworkflow"."workflow_runs"',
    '"openworkflow"."step_attempts"',
    "openworkflow.workflow_signals",
    "openworkflow.workflow_schedules",
  ])(
    "the audit finds a query of %s, and a second one in the same function",
    (table) => {
      const read = `await getSystemDb().execute(sql\`select 1 from other, ${table}\`)\n`
      const inOrg = `await withOrgDbContext(orgId, (db) => db.execute(sql\`select 1 from ${table}\`))\n`
      const one = `async function read() {\n${read}}\n`
      expect(jobReadsWithoutOrg(one)).toEqual([["read", 1]])
      expect(
        jobReadsWithoutOrg(`async function read() {\n${read}${read}}\n`),
      ).toEqual([["read", 2]])
      expect(
        jobReadsWithoutOrg(`async function read() {\n${inOrg}}\n`),
      ).toEqual([])
    },
  )

  it("the audit counts each call of a piece of job history SQL", () => {
    const call = "await getSystemDb().execute(liveShasQuery())\n"
    expect(
      jobReadsWithoutOrg(`async function read() {\n${call}${call}}\n`),
    ).toEqual([["read", 2]])
    expect(
      jobReadsWithoutOrg(
        `async function read() {\n await getOrgDb().execute(sql\`\${ingestionRunTree(id)} select 1\`)\n}\n`,
      ),
    ).toEqual([])
  })

  it("each file of the table owner still names the job history", () => {
    for (const file of JOB_HISTORY_OWNERS)
      expect(readFileSync(join(SRC, file), "utf8")).toMatch(JOB_TABLE)
  })

  it.each([
    [
      "a client that it gets",
      "await withOrgDbContext(orgId, async () => 1)\n await client.execute(QUERY)",
      1,
    ],
    [
      "a client that it gets, in the handler",
      "await withOrgDbContext(orgId, (db) => client.execute(QUERY))",
      1,
    ],
    [
      "the system connection, in the handler",
      "await withOrgDbContext(orgId, (db) => getSystemDb().execute(QUERY))",
      1,
    ],
    [
      "a constant of getOrgDb",
      "const db = getOrgDb()\n await db.execute(QUERY)",
      0,
    ],
    [
      "a constant of the system connection",
      "const db = getSystemDb()\n await db.execute(QUERY)",
      1,
    ],
    ["getOrgDb", "await getOrgDb().update(jobs).where(QUERY)", 0],
    [
      "the client of the handler",
      "await withOrgDbContext(orgId, (db) => db.select().from(jobs).where(and(QUERY)))",
      0,
    ],
  ])("the audit reads the connection of each query: %s", (_, body, reads) => {
    const query = "sql`select 1 from openworkflow.workflow_runs`"
    expect(
      jobReadsWithoutOrg(
        `async function read(client: Db) {\n${body.replace("QUERY", query)}\n}\n`,
      ),
    ).toEqual(reads ? [["read", reads]] : [])
  })
})
