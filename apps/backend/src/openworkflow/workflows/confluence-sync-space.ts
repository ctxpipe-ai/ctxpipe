import { z } from "zod"

import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { legacyBindingHandedOver } from "../../domain/workspace-sources/legacy-handover.js"
import { captureConnectorMirrorTarget } from "../../domain/workspaces/capture-connector-mirror.js"
import { decryptForgeSecret } from "../../lib/connection-config.js"
import {
  getForgeInstallationByConnectionId,
  updateConfluenceSpaceSyncState,
} from "../../models/atlassian-connector.js"
import { getConfluenceSyncTargetWithRepoByConnectionId } from "../../models/confluence-sync-target.js"
import { parseConfluenceConfigYamlContent } from "../../services/confluence/config-yaml.js"
import { captureConfluenceContent } from "../../services/confluence/sync.js"
import { defineWorkflow } from "../defineObservedWorkflow.js"
import { waitWhileIngestionPaused } from "../ingestion-pause.js"
import { workspaceConnectorMirror } from "./workspace-connector-mirror.js"

const inputSchema = z.object({
  orgId: z.string().min(1),
  connectionId: z.string().min(1),
  spaceKey: z.string().min(1),
  pageId: z.string().optional(),
  eventType: z.string().optional(),
})

export const confluenceSyncSpace = defineWorkflow(
  { name: "confluence-sync-space", schema: inputSchema },
  async ({ input, step, run }) => {
    await waitWhileIngestionPaused(step, input.orgId)
    const env = parseEnv(process.env)
    // ADR-050: once Workspace sources own the repository, only they write it.
    if (
      await step.run({ name: "check-workspace-sources-handover" }, async () => {
        const target = await getConfluenceSyncTargetWithRepoByConnectionId(
          input.orgId,
          input.connectionId,
        )
        return target
          ? legacyBindingHandedOver("confluence", {
              orgId: input.orgId,
              connectionId: input.connectionId,
              repositoryGitUrl: target.repositoryGitUrl,
            })
          : false
      })
    )
      return {
        status: "superseded" as const,
        spacesProcessed: 0,
        pagesProcessed: 0,
        pagesFailed: 0,
        commitSha: undefined,
        errors: [],
        spaceKey: input.spaceKey,
      }
    const context = await step.run(
      { name: "capture-confluence-target" },
      async () => {
        const target = await getConfluenceSyncTargetWithRepoByConnectionId(
          input.orgId,
          input.connectionId,
        )
        const installation = await getForgeInstallationByConnectionId(
          input.orgId,
          input.connectionId,
        )
        if (
          !installation?.cloudId ||
          !installation.appSystemToken ||
          ["revoked", "uninstalled"].includes(installation.status)
        )
          throw new Error("Forge installation is not ready for Confluence sync")
        if (
          !target?.enabled ||
          !["initial_sync", "live"].includes(target.setupPhase)
        )
          throw new Error("Confluence sync target is not live")
        const captured = await captureConnectorMirrorTarget({
          orgId: input.orgId,
          env,
          repositoryGitUrl: target.repositoryGitUrl,
          mirror: {
            provider: "confluence",
            connectionId: input.connectionId,
            repositoryId: target.repositoryId,
          },
        })
        const config = parseConfluenceConfigYamlContent(captured.config)
        if (!config) throw new Error("confluence/config.yaml was not found")
        return {
          captured,
          config,
          cloudId: installation.cloudId,
          atlassianApiBaseUrl: installation.atlassianApiBaseUrl,
        }
      },
    )
    const captured = await step.run(
      { name: "capture-confluence-content" },
      async () => {
        const installation = await getForgeInstallationByConnectionId(
          input.orgId,
          input.connectionId,
        )
        if (
          !installation?.appSystemToken ||
          installation.cloudId !== context.cloudId ||
          installation.atlassianApiBaseUrl !== context.atlassianApiBaseUrl ||
          ["revoked", "uninstalled"].includes(installation.status)
        )
          throw new Error("Confluence authorization changed")
        return captureConfluenceContent({
          forgeInstallation: {
            id: installation.id,
            cloudId: context.cloudId,
            appSystemToken: decryptForgeSecret(
              installation.appSystemToken,
              env,
            ),
            atlassianApiBaseUrl: context.atlassianApiBaseUrl,
          },
          config: context.config,
          existingPaths: context.captured.paths,
          existingBlobs: context.captured.blobs,
          mode: {
            spaceKey: input.spaceKey,
            pageId: input.pageId,
            eventType: input.eventType,
          },
        })
      },
    )
    const result =
      captured.status !== "failed" &&
      (captured.files.length || captured.deletePaths.length)
        ? await step.runWorkflow(
            workspaceConnectorMirror.spec,
            {
              orgId: input.orgId,
              workspaceId: context.captured.workspaceId,
              revision: context.captured.revision,
              mirror: context.captured.mirror,
              jobId: `wjob_${run.id}_mirror`,
              files: captured.files,
              deletePaths: captured.deletePaths,
            },
            { name: "commit-confluence-mirror" },
          )
        : null
    await step.run({ name: "record-synced-spaces" }, () =>
      withOrgDbContext(input.orgId, async () => {
        for (const space of captured.syncedSpaces)
          await updateConfluenceSpaceSyncState({
            connectionId: input.connectionId,
            ...space,
            lastSyncedAt: run.createdAt,
          })
      }),
    )

    return {
      status: captured.status,
      spacesProcessed: captured.spacesProcessed,
      pagesProcessed: captured.pagesProcessed,
      pagesFailed: captured.pagesFailed,
      commitSha: result?.committed ? result.commitSha : undefined,
      errors: captured.errors,
      spaceKey: input.spaceKey,
    }
  },
)
