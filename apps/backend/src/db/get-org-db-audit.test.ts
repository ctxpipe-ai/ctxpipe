import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const SRC = fileURLToPath(new URL("..", import.meta.url))

/** Production modules allowed to call getOrgDb() without wrapping themselves. */
const ALLOWLIST = new Set(["db/client.ts", "db/org-sql.ts"])

/**
 * The functions that name the job history (`workflow_runs`, `step_attempts`)
 * and open no transaction of an organization themselves, with the reason. A
 * request or a tool never needs one: read in `withOrgDbContext`, where the
 * policy `org_runs_only` applies.
 */
const JOB_READS_WITHOUT_ORG: Record<string, string> = {
  "domain/codesearchCheckoutGc.ts:liveShasQuery":
    "a part of a query: the hourly clean-up of all checkouts lists with it, and each delete runs in the organization's transaction",
  "domain/ingestion/ingest-since.ts:findIngestBase":
    "a workflow step: it names the organization in the query",
  "domain/ingestion/ingest-spend.ts:ingestionRunSpend":
    "a workflow step asks for a run by the id that it started or runs in",
  "domain/ingestion/ingest-spend.ts:ingestionRunTree":
    "a part of a query: `ingestionRunSpend` and `activeIngestionRunTree` run it",
  "domain/ingestion/publish-turn.ts:ingestPublishTurn":
    "a workflow step: it names the organization in the query",
  "domain/upgrades/reingest.ts:ingestionRunState":
    "a workflow step asks for a run by the id that it started or runs in",
  "domain/upgrades/reingest.ts:reingestTurn":
    "a workflow step: it names the organization in the query",
  "domain/upgrades/stop-orphans.ts:stopOrphanedReingestRuns":
    "the worker's upkeep of all runs",
  "domain/workspaces/merge-lease.ts:openRun":
    "a part of a query: each caller runs it in the organization's transaction",
  "models/encrypt-stored-connection-secrets.ts:encryptStoredConnectionSecrets":
    "at startup, for all rows",
  "models/repository-ingestion-owners.ts:projectRepositoryIngestionOwners":
    "the caller gives the organization's transaction",
  "models/repository-ingestion-requests.ts:nativeOwner":
    "the caller gives the organization's transaction",
  "models/repository-ingestion-requests.ts:repositoryIngestionWriteCondition":
    "a part of a query: each caller runs it in the organization's transaction",
  "models/workspace-sources.ts:hasDailySourcesSyncRun":
    "the daily job of all organizations: its input names none",
  "models/workspace-write-jobs.ts:nativeWriteJobOwnerId":
    "a part of a query: each caller runs it in the organization's transaction",
  "openworkflow/crash-loop.ts:markAttemptsFailed":
    "a workflow step asks for a run by the id that it started or runs in",
  "openworkflow/crash-loop.ts:runningStepAttempts":
    "a workflow step asks for a run by the id that it started or runs in",
  "openworkflow/execution-lease.ts:openWorkflowExecution":
    "a workflow step asks for a run by the id that it started or runs in",
  "openworkflow/queue-depth.ts:openWorkflowQueueDepth":
    "a count of the queue, with no content",
  "openworkflow/run-ended.ts:whileWorkflowRunActive":
    "a workflow step asks for a run by the id that it started or runs in",
  "openworkflow/run-ended.ts:workflowRunEnded":
    "only whether a run ended, by an id that the caller read in the organization's transaction or runs in",
  "openworkflow/wake-parked-parents.ts:wakeParkedParents":
    "the worker's upkeep of all runs",
  "openworkflow/workflows/knowledge-purge.ts:cancelQueuedPurges":
    "a workflow step: it names the organization in the query",
  "openworkflow/workflows/knowledge-purge.ts:orgPurgeQueued":
    "a workflow step: it names the organization in the query",
  "openworkflow/workflows/knowledge-purge.ts:purgeWait":
    "a workflow step: it names the organization in the query",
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
    const query =
      /\b(?:from|join|update|into|using)\s+openworkflow\.(?:workflow_runs|step_attempts)\b/i
    const inOrg =
      /\b(?:getOrgDb|withOrgDbContext|withAmbientOrgDb|orgSql|withSandboxInstanceDb)\(/
    const found: string[] = []
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file)
      // Migrate runs as the table owner; a script and a fixture serve no request.
      if (/^(?:db|scripts|test)\//.test(rel)) continue
      const text = readFileSync(file, "utf8")
      if (!query.test(text)) continue
      const starts = [
        ...text.matchAll(
          /^(?:export )?(?:default )?(?:async )?(?:function\*? |const |class )(\w+)/gm,
        ),
      ]
      expect(text.slice(0, starts[0]?.index)).not.toMatch(query)
      starts.forEach((start, i) => {
        const body = text.slice(start.index, starts[i + 1]?.index)
        if (!query.test(body)) return
        if (inOrg.test(body) && !body.includes("getSystemDb(")) return
        found.push(`${rel}:${start[1]}`)
      })
    }
    // Equal, not a subset: an entry with no query goes away too.
    expect(found.sort()).toEqual(Object.keys(JOB_READS_WITHOUT_ORG).sort())
  })
})
