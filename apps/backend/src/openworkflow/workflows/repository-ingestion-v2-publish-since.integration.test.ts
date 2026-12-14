import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { sql } from "drizzle-orm"
import { beforeEach, describe, expect, it } from "vitest"

import { getSystemDb } from "../../db/client.js"
import { INGESTION_SHARD_WORKFLOW_NAME } from "../../domain/ingestion/ingestion-run.js"
import { readIngestSkillBundle } from "../../domain/ingestion/skill-bundle.js"
import {
  bundleDir,
  commitSource,
  folder,
  modelSteps,
  movePinsToTips,
  resetContexts,
  setBundleDir,
  sinceName,
  sinceSha,
  spanExporter,
  startRun,
} from "../../test/ingestion-v2-publish.js"
import { openWorkflowNamespaceId } from "../namespace.js"
import type { IngestionShardInput } from "./ingestion-shard.js"
import type { IngestionV2Output } from "./repository-ingestion-v2.js"

// Ingestion v2 publish: a push run skips the steps whose input did not
// change since its base (CTX-2110, CTX-1101). The fixture is
// src/test/ingestion-v2-publish.ts. The bundle has the fixture model skill
// `classify-kind` and the real `dependencies` scripts (root skills that read
// their root), and the real `instruction-areas` scripts (a repository-wide
// skill that reads the practice documents). The fixture model writes no
// file for `dependencies` and `instruction-areas`.
describe("ingestion v2 publish: the base of a push run", () => {
  beforeEach(resetContexts, 60_000)

  it(
    "runs the root steps of a changed root and instruction-areas only when a practice document changed; a full run runs each step",
    { timeout: 900_000 },
    async () => {
      const fixtureBundle = bundleDir
      const nextDir = mkdtempSync(join(folder, "since-bundle-"))
      cpSync(fixtureBundle, nextDir, { recursive: true })
      const real = await readIngestSkillBundle()
      for (const file of real.files.filter(
        (f) =>
          f.path.startsWith("instruction-areas/") ||
          f.path.startsWith("dependencies/"),
      )) {
        mkdirSync(dirname(join(nextDir, file.path)), { recursive: true })
        writeFileSync(join(nextDir, file.path), file.content, {
          mode: file.executable ? 0o755 : 0o644,
        })
      }
      setBundleDir(nextDir)
      try {
        let time = Date.parse("2026-12-12T00:00:00.000Z")
        /** Run at `sha` to the end; returns its model steps by skill and root. */
        const run = async (sha: string, push: boolean) => {
          const from = modelSteps.length
          time += 60_000
          const handle = await startRun(
            new Date(time).toISOString(),
            sinceName,
            sha,
            undefined,
            push,
          )
          const result: IngestionV2Output = await handle.result({
            timeoutMs: 400_000,
          })
          expect(result, JSON.stringify(result)).toMatchObject({
            status: "done",
          })
          await movePinsToTips()
          const steps = modelSteps
            .slice(from)
            .map((step) => step.split(":").slice(1, 3).join(":"))
          const span = spanExporter
            .getFinishedSpans()
            .find(
              (s) =>
                s.name === "ingestion.run" &&
                s.attributes["ctxpipe.ingest.run.id"] === handle.workflowRun.id,
            )
          return {
            id: handle.workflowRun.id,
            steps,
            result,
            attributes: span?.attributes ?? {},
          }
        }
        /**
         * The roots with the `unchanged` mark in the input of the
         * repository child of run `runId`: `find-stores.mjs` reads them
         * (CTX-2109).
         */
        const repositoryMarks = async (runId: string) => {
          const children = await getSystemDb().execute<{
            input: IngestionShardInput
          }>(sql`
            select input from openworkflow.workflow_runs
            where namespace_id = ${openWorkflowNamespaceId()}
              and workflow_name = ${INGESTION_SHARD_WORKFLOW_NAME}
              and input->>'runId' = ${runId}
              and input->>'mode' = 'repository'
          `)
          expect(children.rows.length).toBeGreaterThan(0)
          return [
            ...new Set(
              children.rows.flatMap((row) =>
                row.input.roots.flatMap((r) => (r.unchanged ? [r.path] : [])),
              ),
            ),
          ].sort()
        }
        const ran = (steps: string[], skill: string, root: string) =>
          steps.filter((s) => s.startsWith(root) && s.endsWith(`:${skill}`))
            .length
        // Two Workspaces declare the source: each step runs in each.
        const ORDERS = "packages/orders~"
        const BILLING = "packages/billing~"
        const REPOSITORY = "repository"

        // A push with no base runs each step, and records the base.
        const first = await run(sinceSha, true)
        expect(first.attributes).toMatchObject({
          "ctxpipe.ingest.since": "full",
        })
        expect(ran(first.steps, "classify-kind", ORDERS)).toBe(2)
        expect(ran(first.steps, "dependencies", ORDERS)).toBe(2)
        expect(ran(first.steps, "classify-kind", BILLING)).toBe(2)
        expect(ran(first.steps, "dependencies", BILLING)).toBe(2)
        expect(ran(first.steps, "instruction-areas", REPOSITORY)).toBe(2)
        if (!("workspaces" in first.result)) throw new Error("No output")
        for (const entry of first.result.workspaces)
          expect(entry.current).toMatchObject({
            partialRoots: [],
            partialSkills: [],
          })

        // A push that changes code of one root: only that root runs its
        // root steps, and no practice document changed.
        const code = commitSource(sinceName, {
          "packages/orders/src/index.ts": "export const orders = 2\n",
        })
        const second = await run(code, true)
        expect(second.attributes).toMatchObject({
          "ctxpipe.ingest.since": "base",
          "ctxpipe.ingest.since.changed_paths": 1,
          "ctxpipe.ingest.instructions.changed": false,
        })
        expect(ran(second.steps, "classify-kind", ORDERS)).toBe(2)
        expect(ran(second.steps, "dependencies", ORDERS)).toBe(2)
        expect(ran(second.steps, "classify-kind", BILLING)).toBe(0)
        expect(ran(second.steps, "dependencies", BILLING)).toBe(0)
        expect(ran(second.steps, "instruction-areas", REPOSITORY)).toBe(0)
        expect(await repositoryMarks(second.id)).toContain("packages/billing")
        expect(await repositoryMarks(second.id)).not.toContain(
          "packages/orders",
        )

        // `datasources-infra` failed in the base run: the repository child
        // gets no `unchanged` mark, so each root with store evidence waits
        // again. The root steps of an unchanged root still skip (CTX-2109).
        await getSystemDb().execute(sql`
          update openworkflow.workflow_runs
          set output = jsonb_set(output, '{workspaces}', (
            select jsonb_agg(jsonb_set(
              w, '{current,partialSkills}', '["datasources-infra"]'::jsonb
            ))
            from jsonb_array_elements(output->'workspaces') w
          ))
          where namespace_id = ${openWorkflowNamespaceId()}
            and id = ${second.id}
        `)

        // A push that changes a practice document of the billing root.
        const rules = commitSource(sinceName, {
          "packages/billing/AGENTS.md": "# Billing\n\nKeep amounts in cents.\n",
        })
        const third = await run(rules, true)
        expect(third.attributes).toMatchObject({
          "ctxpipe.ingest.since": "base",
          "ctxpipe.ingest.instructions.changed": true,
        })
        expect(ran(third.steps, "classify-kind", ORDERS)).toBe(0)
        expect(ran(third.steps, "dependencies", ORDERS)).toBe(0)
        expect(ran(third.steps, "classify-kind", BILLING)).toBe(2)
        expect(ran(third.steps, "dependencies", BILLING)).toBe(2)
        expect(ran(third.steps, "instruction-areas", REPOSITORY)).toBe(2)
        expect(await repositoryMarks(third.id)).toEqual([])

        // A push at the same SHA changes nothing: only the repository-wide
        // `dependencies` step runs, which reads no single root.
        const same = await run(rules, true)
        expect(same.attributes).toMatchObject({
          "ctxpipe.ingest.since.changed_paths": 0,
        })
        expect(new Set(same.steps)).toEqual(
          new Set(["repository:dependencies"]),
        )

        // A full run (the manual re-index) runs each step.
        const full = await run(rules, false)
        expect(full.attributes).toMatchObject({
          "ctxpipe.ingest.since": "full",
          "ctxpipe.ingest.since.reason": "full_reingest",
        })
        expect(ran(full.steps, "classify-kind", ORDERS)).toBe(2)
        expect(ran(full.steps, "dependencies", ORDERS)).toBe(2)
        expect(ran(full.steps, "classify-kind", BILLING)).toBe(2)
        expect(ran(full.steps, "dependencies", BILLING)).toBe(2)
        expect(ran(full.steps, "instruction-areas", REPOSITORY)).toBe(2)
      } finally {
        setBundleDir(fixtureBundle)
      }
    },
  )
})
