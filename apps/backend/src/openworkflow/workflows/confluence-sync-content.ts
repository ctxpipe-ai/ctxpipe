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
import {
  finalizeConfluenceSyncTargetAfterContentWorkflow,
  getConfluenceSyncTargetWithRepoByConnectionId,
} from "../../models/confluence-sync-target.js"
import {
  activateConnectorSync,
  assertConnectorContentSyncBinding,
  connectorContentBindingSchema,
} from "../../models/connector-content-sync.js"
import {
  type CapturedConnectorBinding,
  lockConnectorFinalizationBinding,
} from "../../models/connector-finalization.js"
import { parseConfluenceConfigYamlContent } from "../../services/confluence/config-yaml.js"
import { captureConfluenceContent } from "../../services/confluence/sync.js"
import { parsedRepoScopeSchema } from "../confluence-scope-repo-schema.js"
import { defineWorkflow } from "../defineObservedWorkflow.js"
import { waitWhileIngestionPaused } from "../ingestion-pause.js"
import { workspaceConnectorMirror } from "./workspace-connector-mirror.js"

const inputSchema = z.object({
  contentSyncBinding: connectorContentBindingSchema.optional(),
  configKey: z.string().optional(),
  orgId: z.string().min(1),
  connectionId: z.string().min(1),
  contentSyncGeneration: z.number().int().nonnegative().default(0),
  orgSlug: z.string().min(1),
  scopeFromRepo: parsedRepoScopeSchema.optional(),
})

export const confluenceSyncContent = defineWorkflow(
  { name: "confluence-sync-content", schema: inputSchema },
  async ({ input, step, run }) => {
    await waitWhileIngestionPaused(step, input.orgId)
    if (
      !(await step.run({ name: "activate-content-sync" }, () =>
        activateConnectorSync({
          purpose: "content",
          orgId: input.orgId,
          connectionId: input.connectionId,
          workflowRunId: run.id,
        }),
      ))
    )
      return {
        status: "superseded" as const,
        written: 0,
        deleted: 0,
        failures: [],
      }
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
        written: 0,
        deleted: 0,
        failures: [],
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
        if (
          input.contentSyncBinding &&
          (target.repositoryId !== input.contentSyncBinding.repositoryId ||
            target.branch !== input.contentSyncBinding.branch ||
            installation.cloudId !== input.contentSyncBinding.cloudId ||
            installation.atlassianApiBaseUrl !==
              input.contentSyncBinding.atlassianApiBaseUrl)
        )
          throw new Error("Connector content target was superseded")
        await assertConnectorContentSyncBinding(input)
        const captured = await captureConnectorMirrorTarget({
          contentSyncGeneration: input.contentSyncGeneration ?? 0,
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
          target,
          captured,
          config,
          cloudId: installation.cloudId,
          atlassianApiBaseUrl: installation.atlassianApiBaseUrl,
        }
      },
    )
    const binding: CapturedConnectorBinding = {
      contentSyncGeneration:
        context.captured.contentSyncGeneration ??
        input.contentSyncGeneration ??
        0,
      repositoryId: context.target.repositoryId,
      revision: context.captured.revision,
      provider: {
        kind: "confluence",
        cloudId: context.cloudId,
        atlassianApiBaseUrl: context.atlassianApiBaseUrl,
      },
    }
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
      withOrgDbContext(input.orgId, async (db) => {
        if (
          !(await lockConnectorFinalizationBinding(
            db,
            binding,
            input.connectionId,
          ))
        )
          return
        for (const space of captured.syncedSpaces)
          await updateConfluenceSpaceSyncState({
            connectionId: input.connectionId,
            ...space,
            lastSyncedAt: run.createdAt,
          })
      }),
    )
    await step.run({ name: "finalize-setup-phase" }, () =>
      finalizeConfluenceSyncTargetAfterContentWorkflow({
        connectionId: input.connectionId,
        workflowStatus: captured.status,
        binding,
      }),
    )
    return {
      status: captured.status,
      spacesProcessed: captured.spacesProcessed,
      pagesProcessed: captured.pagesProcessed,
      pagesFailed: captured.pagesFailed,
      commitShas: result?.committed ? [result.commitSha] : [],
      errors: captured.errors,
    }
  },
)
