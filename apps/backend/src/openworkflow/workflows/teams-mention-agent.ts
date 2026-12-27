import { z } from "zod"

import { parseEnv } from "../../config/env.js"
import {
  readWorkspaceBlobs,
  writeWorkspaceSlice,
} from "../../domain/workspace-sources/write-slice.js"
import { getMicrosoftConnection } from "../../models/microsoft-connector.js"
import { listConnectionSourceRows } from "../../models/workspace-sources.js"
import { getLogger } from "../../observability/logger.js"
import { captureWorkspaceLinks } from "../../services/connectors/mention-capture.js"
import {
  TEAMS_ANSWER_WORKING,
  type TeamsCaptureOutcome,
  teamsAnswer,
} from "../../services/teams/answers.js"
import { TeamsBotError, writeTeamsMessage } from "../../services/teams/bot.js"
import { captureTeamsThread } from "../../services/teams/capture.js"
import { teamsSourceAdapter } from "../../services/teams/source-adapter.js"
import { defineWorkflow } from "../defineObservedWorkflow.js"
import {
  isStepRetryPending,
  isWorkflowControlSignal,
} from "../isSleepSignal.js"

/**
 * The capture of one mention of the bot (ADR-091). The input and the step
 * results hold only ids: the worker reads the messages from Microsoft, and
 * only the files of the capture hold their text.
 */
export const teamsMentionAgent = defineWorkflow(
  {
    logFields: (input) => ({ connectionId: input.connectionId }),
    name: "teams-mention-agent",
    schema: z.object({
      orgId: z.string().min(1),
      connectionId: z.string().min(1),
      serviceUrl: z.string().min(1),
      /** The id of the bound team. */
      teamId: z.string().min(1),
      channelId: z.string().min(1),
      rootId: z.string().min(1),
      mentionId: z.string().min(1),
    }),
  },
  async ({ input, step, run }) => {
    const env = parseEnv(process.env)
    const { orgId, connectionId, teamId, channelId, rootId } = input
    const channel = { teamId, channelId }
    const address = { serviceUrl: input.serviceUrl, channelId, rootId }
    /** The connection now, only while the team is bound to it. */
    const boundConnection = async () => {
      const connection = await getMicrosoftConnection(
        { type: "teams", orgId, connectionId },
        env,
      )
      return connection?.teams?.some(({ id }) => id === teamId)
        ? connection
        : null
    }
    const start = await step.run({ name: "find-sources" }, async () => {
      const connection = await boundConnection()
      if (!connection) return "removed" as const
      if (connection.status !== "installed") return "reconnect" as const
      const rows = await listConnectionSourceRows({
        orgId,
        connectionId,
        status: "ok",
      })
      const isSelected = rows.some(({ source }) =>
        teamsSourceAdapter.matchesEvent?.({
          event: channel,
          scope: source.scope as Parameters<
            typeof teamsSourceAdapter.managedPaths
          >[0],
        }),
      )
      if (!isSelected) return "no_source" as const
      // The first post of a thread has no discussion yet, as in Slack.
      return input.mentionId === rootId
        ? ("needs_thread" as const)
        : ("ready" as const)
    })
    // The connection went away after the mention: nobody expects an answer.
    if (start === "removed") return { kind: "removed" as const }

    let statusId: string | null = null
    let outcome: TeamsCaptureOutcome
    let failure: unknown
    if (start !== "ready") outcome = { kind: "failed", errorCode: start }
    else {
      statusId = await step.run({ name: "post-working-status" }, () =>
        // The answer at the end is a new message when this one fails.
        writeTeamsMessage({ env, address, text: TEAMS_ANSWER_WORKING }).catch(
          () => null,
        ),
      )
      try {
        outcome = await step.run(
          { name: "capture-thread", retryPolicy: { maximumAttempts: 5 } },
          async () => {
            const connection = await boundConnection()
            if (!connection)
              return { kind: "failed", errorCode: "reconnect" } as const
            return captureTeamsThread({
              orgId,
              env,
              connection,
              channel,
              rootId,
              mentionId: input.mentionId,
              capturedAt: run.createdAt.toISOString(),
              write: async (slice) => {
                const { queued, isUnchanged } = await writeWorkspaceSlice(
                  slice,
                  env,
                )
                // The sources changed a moment ago: the next try reads them.
                if (!queued && !isUnchanged)
                  throw new Error("The Workspace did not take the capture")
              },
              readExisting: (workspaceId, owners) =>
                readWorkspaceBlobs({ orgId, workspaceId, env, owners }),
            })
          },
        )
      } catch (error) {
        if (isWorkflowControlSignal(error) || isStepRetryPending(error))
          throw error
        failure = error
        outcome = { kind: "failed", errorCode: "capture_failed" }
      }
    }
    await step.run({ name: "publish-answer" }, async () => {
      const text = teamsAnswer(
        outcome,
        outcome.kind === "captured"
          ? await captureWorkspaceLinks({
              orgId,
              workspaceIds: outcome.workspaces,
              threadPath: outcome.threadPath,
              env,
            })
          : [],
      )
      try {
        if (statusId) {
          await writeTeamsMessage({ env, address, text, activityId: statusId })
          return
        }
      } catch {
        // Somebody deleted the status message. A new one has the answer.
      }
      try {
        await writeTeamsMessage({ env, address, text })
      } catch (error) {
        // 403 and 404: the bot is not in the team any more, or the thread is
        // gone. A new try cannot help.
        if (
          !(error instanceof TeamsBotError) ||
          ![403, 404].includes(error.status)
        )
          throw error
        getLogger().warn("teams_mention_answer_refused", {
          connectionId,
          status: error.status,
        })
      }
    })
    if (failure) throw failure
    return outcome
  },
)
