import { BackendPostgres } from "openworkflow/postgres"
import { expect, it } from "vitest"

import { knowledgeProjectionVersion } from "../../knowledge-plane/change-set.js"
import {
  beginKnowledgeRun,
  completeKnowledgeRun,
} from "../../models/knowledge-state.js"
import { planeEmbeddingConfig } from "../../retrieval/embeddings/textEmbeddings.js"
import { withNativeHydrationFixture } from "../../test/native-hydration-fixture.js"
import { openWorkflowNamespaceId } from "../namespace.js"
import { workspaceTipCheck } from "./workspace-tip-check.js"

// The upgrade path of a knowledge head at the tip with the vectors of
// another embedding model (CTX-1785), with a real Postgres, Git and
// OpenWorkflow. No worker runs the projection here; the test reads the
// queued runs.
it(
  "queues the knowledge projection of a Workspace whose head at the tip holds the vectors of another embedding model, once an hour, until a run embeds it again",
  { timeout: 90_000 },
  async () => {
    await withNativeHydrationFixture({}, async (f) => {
      await f.publish()
      const key = {
        orgId: f.org.id,
        workspaceId: f.workspaceId,
        branch: "main",
      }
      const projectWith = async (embeddingModel: string) => {
        await beginKnowledgeRun({ ...key, isDefault: true })
        await completeKnowledgeRun({
          ...key,
          tip: f.sha,
          treeVersion: 1,
          baseBranch: null,
          projectionVersion: knowledgeProjectionVersion({
            embeddingModel,
            dimensions: planeEmbeddingConfig().dimensions,
            root: "",
            converter: "test-converter",
            visionModel: "test-vision",
          }),
          failedCount: 0,
          caseDuplicateRows: 0,
          caseDuplicates: 0,
        })
      }
      const tipCheck = async (hour: string) => {
        const run = await f.runner.runWorkflow(workspaceTipCheck.spec, {
          orgId: f.org.id,
          hour,
        })
        await run.result({ timeoutMs: 30_000 })
      }
      const queue = await BackendPostgres.connect(f.databaseUrl, {
        runMigrations: false,
        namespaceId: openWorkflowNamespaceId(),
      })
      try {
        const projections = async () =>
          (await queue.listWorkflowRuns({ limit: 1000 })).data.filter(
            (run) =>
              run.workflowName === "knowledge-projection" &&
              (run.input as { workspaceId?: string }).workspaceId ===
                f.workspaceId,
          ).length

        // An upgrade from Titan Text Embeddings V2: the head is at the tip,
        // and no new commit comes.
        await projectWith("amazon.titan-embed-text-v2:0")
        const before = await projections()
        await tipCheck("2026-11-30T01")
        await tipCheck("2026-11-30T01")
        expect(await projections()).toBe(before + 1)

        await projectWith(planeEmbeddingConfig().model)
        await tipCheck("2026-11-30T02")
        expect(await projections()).toBe(before + 1)
      } finally {
        await queue.stop()
      }
    })
  },
)
