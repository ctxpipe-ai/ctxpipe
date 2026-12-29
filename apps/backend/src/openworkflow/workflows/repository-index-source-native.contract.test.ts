import { chmod, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { join } from "node:path"

import { eq } from "drizzle-orm"
import { OpenWorkflow } from "openworkflow"
import { BackendPostgres } from "openworkflow/postgres"
import { expect, it } from "vitest"

import { withOrgIdContext } from "../../auth/withAuth.js"
import { withOrgDbContext } from "../../db/client.js"
import { repositoryCheckouts } from "../../db/schema/repository_checkouts.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { fetchFiles } from "../../domain/codeIngestion/codesearchClient.js"
import { withRepositorySourceRevision } from "../../domain/codeIngestion/source-revision-context.js"
import {
  getRepositoryForOrg,
  markRepositoryIndexingReady,
} from "../../models/repositories.js"
import { codeSearch } from "../../retrieval/services/codeSearch.js"
import { withNativeIndexFixture } from "../../test/native-index-fixture.js"
import { graphFindSymbolTool } from "../../tools/codegraphTools.js"
import { getFileTool } from "../../tools/getFile.js"
import { searchTool } from "../../tools/search.js"
import { enqueueRepositoryIngestionWorkflow } from "../enqueue-repository-ingestion.js"
import { openWorkflowNamespaceId } from "../namespace.js"
import { repositoryIndex } from "./repository-index.js"
import { repositoryIngestionOrchestrator } from "./repository-ingestion-orchestrator.js"
import { repositoryIngestion } from "./repository-ingestion.js"

it(
  "keeps the published source files and search when an older index finishes last",
  { timeout: 45_000 },
  async () => {
    await withNativeIndexFixture(async (f) => {
      await withOrgDbContext(f.org.id, (db) =>
        db.insert(repositoryCheckouts).values({
          id: `co_${f.namespace}`,
          orgId: f.org.id,
          repositoryId: f.repositoryId,
          ref: "trunk",
          checkoutKey: "default",
        }),
      )
      const index = async (targetHash: string) => {
        const handle = await f.runner.runWorkflow(repositoryIndex.spec, {
          orgId: f.org.id,
          repositoryId: f.repositoryId,
          targetHash,
        })
        expect(await handle.result({ timeoutMs: 15_000 })).toMatchObject({
          targetHash,
          searchIndexOk: true,
        })
      }
      await index(f.sha)
      await writeFile(
        join(f.remote, "AGENTS.md"),
        "# New published source\nUse cobaltcedar instructions.\n",
      )
      f.git("add", "AGENTS.md")
      f.git(
        "-c",
        "user.name=Contract",
        "-c",
        "user.email=contract@example.test",
        "commit",
        "-m",
        "Publish newer source",
      )
      const newer = f.git("rev-parse", "HEAD")
      const upstream = process.env.CODESEARCH_URL
      if (!upstream) throw new Error("Native codesearch URL missing")
      let release!: () => void
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      let holding = false
      const proxy = createServer(async (request, response) => {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        const body = Buffer.concat(chunks)
        if (
          request.url?.endsWith("/index/clone-checkout") &&
          JSON.parse(body.toString()).targetHash === f.sha
        ) {
          holding = true
          await released
        }
        const result = await fetch(`${upstream}${request.url}`, {
          method: request.method,
          headers: {
            authorization: String(request.headers.authorization ?? ""),
            "content-type": "application/json",
          },
          ...(body.length ? { body } : {}),
        })
        response.writeHead(result.status, {
          "content-type":
            result.headers.get("content-type") ?? "application/json",
        })
        response.end(Buffer.from(await result.arrayBuffer()))
      })
      await new Promise<void>((resolve) =>
        proxy.listen(0, "127.0.0.1", resolve),
      )
      const address = proxy.address()
      if (!address || typeof address === "string")
        throw new Error("Clone proxy missing")
      process.env.CODESEARCH_URL = `http://127.0.0.1:${address.port}`
      const older = index(f.sha)
      void older.catch(() => undefined)
      try {
        await expect.poll(() => holding, { timeout: 15_000 }).toBe(true)
        await index(newer)
        await withOrgDbContext(f.org.id, () =>
          markRepositoryIndexingReady({
            repositoryId: f.repositoryId,
            targetHash: newer,
          }),
        )
        release()
        await older
      } finally {
        release()
        await older.catch(() => undefined)
        process.env.CODESEARCH_URL = upstream
        await new Promise<void>((resolve, reject) =>
          proxy.close((error) => (error ? reject(error) : resolve())),
        )
      }
      expect(await getRepositoryForOrg(f.org.id, f.repositoryId)).toMatchObject(
        { indexingStatus: "ready", indexingStepKey: null },
      )
      expect(await fetchFiles(f.repositoryId, f.org.id, ["AGENTS.md"])).toEqual(
        {
          "AGENTS.md":
            "# New published source\nUse cobaltcedar instructions.\n",
        },
      )
      const results = await codeSearch(f.org.id, {
        repositoryIds: [f.repositoryId],
        query: "cobaltcedar",
      })
      expect(results[0]?.response.Files).toMatchObject([
        { FileName: "AGENTS.md", Version: newer },
      ])
      await withOrgIdContext(f.org, () =>
        withRepositorySourceRevision(
          {
            orgId: f.org.id,
            repositoryId: f.repositoryId,
            sha: f.sha,
          },
          async () => {
            expect(
              await graphFindSymbolTool.invoke({
                repositoryId: f.repositoryId,
                symbol: "fixture",
              }),
            ).toContain("find_symbol")
            expect(
              await getFileTool.invoke({
                repositoryId: f.repositoryId,
                path: "AGENTS.md",
              }),
            ).toContain("amberquartz")
            expect(
              await searchTool.invoke({
                repositoryId: f.repositoryId,
                query: "amberquartz",
              }),
            ).toContain("AGENTS.md")
          },
        ),
      )
      expect(
        await withOrgIdContext(f.org, () =>
          getFileTool.invoke({
            repositoryId: f.repositoryId,
            path: "AGENTS.md",
          }),
        ),
      ).toContain("cobaltcedar")
    }, false)
  },
)

it(
  "keeps serving the last complete revision after the next Zoekt build fails",
  { timeout: 45_000 },
  async () => {
    await withNativeIndexFixture(async (f) => {
      const first = await f.runner.runWorkflow(repositoryIndex.spec, {
        orgId: f.org.id,
        repositoryId: f.repositoryId,
        targetHash: f.sha,
      })
      expect(await first.result({ timeoutMs: 15_000 })).toMatchObject({
        searchIndexOk: true,
      })
      await withOrgDbContext(f.org.id, () =>
        markRepositoryIndexingReady({
          repositoryId: f.repositoryId,
          targetHash: f.sha,
        }),
      )
      await writeFile(
        join(f.remote, "AGENTS.md"),
        "# Incomplete newer source\nUse cobaltcedar instructions.\n",
      )
      f.git("add", "AGENTS.md")
      f.git(
        "-c",
        "user.name=Contract",
        "-c",
        "user.email=contract@example.test",
        "commit",
        "-m",
        "Incomplete index",
      )
      // A source-only repository has no extraction destination; run the entire
      // production owner/producer/index chain without allocating a model.
      await withOrgDbContext(f.org.id, (db) =>
        db.delete(workspaces).where(eq(workspaces.id, f.workspaceId)),
      )
      const backend = await BackendPostgres.connect(f.databaseUrl, {
        namespaceId: openWorkflowNamespaceId(),
        runMigrations: false,
      })
      const runner = new OpenWorkflow({ backend })
      runner.implementWorkflow(
        repositoryIngestionOrchestrator.spec,
        repositoryIngestionOrchestrator.fn,
      )
      runner.implementWorkflow(repositoryIngestion.spec, repositoryIngestion.fn)
      runner.implementWorkflow(repositoryIndex.spec, repositoryIndex.fn)
      const worker = runner.newWorker({ concurrency: 3 })
      await chmod(f.cold, 0o500)
      try {
        const owner = await enqueueRepositoryIngestionWorkflow(
          { orgId: f.org.id, repositoryId: f.repositoryId },
          {
            error: (error) => {
              throw error
            },
          },
        )
        if (!owner || "refused" in owner)
          throw new Error("The fixture repository was not admitted")
        expect
          .soft(await getRepositoryForOrg(f.org.id, f.repositoryId))
          .toMatchObject({
            indexReady: true,
            lastIngestedHash: f.sha,
            indexingStatus: "queued",
          })
        await worker.start()
        await expect
          .poll(
            async () =>
              (
                await backend.getWorkflowRun({
                  workflowRunId: owner.workflowRunId,
                })
              )?.status,
            { timeout: 25_000 },
          )
          .toBe("completed")
      } finally {
        await worker.stop()
        await backend.stop()
        await chmod(f.cold, 0o700)
      }
      expect(await getRepositoryForOrg(f.org.id, f.repositoryId)).toMatchObject(
        {
          lastIngestedHash: f.sha,
          indexingStatus: "complete_with_issues",
          indexReady: true,
        },
      )
      expect(await fetchFiles(f.repositoryId, f.org.id, ["AGENTS.md"])).toEqual(
        {
          "AGENTS.md":
            "# Revision search contract\nUse amberquartz instructions.\n",
        },
      )
      const results = await codeSearch(f.org.id, {
        repositoryIds: [f.repositoryId],
        query: "amberquartz",
      })
      expect(results[0]?.response.Files).toMatchObject([
        { FileName: "AGENTS.md", Version: f.sha },
      ])
    }, false)
  },
)
