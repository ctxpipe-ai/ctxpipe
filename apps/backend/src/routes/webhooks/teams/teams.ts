import { createHash } from "node:crypto"

import type { OpenAPIHono } from "@hono/zod-openapi"
import { eq } from "drizzle-orm"
import { z } from "zod"

import type { AppEnv } from "../../../app/env.js"
import { getSystemDb } from "../../../db/client.js"
import { verifications } from "../../../db/schema/auth.js"
import {
  TEAMS_MESSAGE_ID,
  teamsChannelKey,
} from "../../../domain/workspace-sources/providers/teams.js"
import {
  listConnectionDirectoryByMicrosoftTeam,
  microsoftTeamKey,
} from "../../../models/connection-directory.js"
import { getMicrosoftConnectionConfig } from "../../../models/microsoft-connector.js"
import {
  detachedErrorLog,
  dropRequestTelemetry,
  getLogger,
} from "../../../observability/logger.js"
import { enqueueWorkflow } from "../../../openworkflow/client.js"
import { teamsMentionAgent } from "../../../openworkflow/workflows/teams-mention-agent.js"
import { microsoftAppOf } from "../../../services/microsoft-entra/oauth.js"
import { TEAMS_ANSWER_NOT_BOUND } from "../../../services/teams/answers.js"
import {
  type TeamsThreadAddress,
  teamsServiceUrl,
  writeTeamsMessage,
} from "../../../services/teams/bot.js"
import { teamsProvider } from "../../../services/teams/client.js"
import { verifyTeamsRequestToken } from "../../../services/teams/verify-request.js"
import { noteResolvedWebhookConnections } from "../attribution.js"

/**
 * The ids of a bot request. The schema has no field for the text or for the
 * name of a person, so nothing after the parse can hold them.
 */
const activitySchema = z.object({
  type: z.string(),
  id: z.string().optional(),
  channelId: z.string(),
  serviceUrl: z.string(),
  recipient: z.object({ id: z.string() }).optional(),
  conversation: z
    .object({ id: z.string(), tenantId: z.string().optional() })
    .optional(),
  entities: z
    .array(
      z.object({
        type: z.string().optional(),
        mentioned: z.object({ id: z.string().optional() }).optional(),
      }),
    )
    .optional(),
  channelData: z
    .object({
      tenant: z.object({ id: z.guid() }).optional(),
      team: z.object({ id: z.string() }).optional(),
      channel: z.object({ id: z.string() }).optional(),
    })
    .optional(),
})

/**
 * The endpoint of the Teams bot (ADR-091). With `ChannelMessage.Read.Group`,
 * Teams sends each message of a team, not only the mentions
 * (https://learn.microsoft.com/en-us/microsoftteams/platform/graph-api/rsc/resource-specific-consent).
 * So the first check after the sender is the mention, and a message without
 * one leaves nothing behind.
 */
export function registerTeamsWebhookRoute(app: OpenAPIHono<AppEnv>) {
  app.post("/api/v1/webhook/teams", async (c) => {
    const env = c.var.env
    const botId = microsoftAppOf(teamsProvider, env)?.clientId
    if (!botId)
      return c.json({ error: "Microsoft Teams is not configured" }, 503)
    // The token first: nothing reads the body of an unknown sender.
    let signedServiceUrl: string | null
    try {
      signedServiceUrl = await verifyTeamsRequestToken(
        c.req.header("authorization"),
        botId,
      )
    } catch (error) {
      getLogger().error(
        error instanceof Error ? error : new Error("Unknown error"),
        { step: "teams_webhook.keys" },
      )
      return c.json({ error: "Try again later" }, 503)
    }
    if (!signedServiceUrl) return c.json({ error: "Invalid bot token" }, 401)
    const parsed = activitySchema.safeParse(
      await c.req.raw.json().catch(() => null),
    )
    if (!parsed.success) return c.json({ error: "Invalid bot request" }, 400)
    const activity = parsed.data
    const serviceUrl = teamsServiceUrl(activity.serviceUrl)
    if (
      !serviceUrl ||
      serviceUrl !== teamsServiceUrl(signedServiceUrl) ||
      activity.channelId !== "msteams"
    )
      return c.json({ error: "Invalid bot request" }, 403)

    const bot = `28:${botId}`.toLowerCase()
    const isMention =
      activity.type === "message" &&
      activity.recipient?.id.toLowerCase() === bot &&
      activity.entities?.some(
        ({ type, mentioned }) =>
          type === "mention" && mentioned?.id?.toLowerCase() === bot,
      )
    if (!isMention) {
      dropRequestTelemetry()
      return c.json({}, 200)
    }

    // Only a channel has a team. A private chat is not in the scope.
    const { tenant, team, channel } = activity.channelData ?? {}
    const [channelId = "", rootId = ""] = (
      activity.conversation?.id ?? ""
    ).split(";messageid=")
    const mentionId = activity.id ?? ""
    if (
      !tenant ||
      !team ||
      !teamsChannelKey(channelId) ||
      !TEAMS_MESSAGE_ID.test(rootId) ||
      channelId !== channel?.id ||
      !TEAMS_MESSAGE_ID.test(mentionId) ||
      (activity.conversation?.tenantId ?? tenant.id).toLowerCase() !==
        tenant.id.toLowerCase()
    )
      return c.json({}, 200)
    const address: TeamsThreadAddress = { serviceUrl, channelId, rootId }
    const [holder] = await listConnectionDirectoryByMicrosoftTeam(
      microsoftTeamKey(tenant.id, team.id),
    )
    // The row of the organization decides, not the directory.
    const connection =
      holder &&
      (await getMicrosoftConnectionConfig({
        type: "teams",
        orgId: holder.orgId,
        connectionId: holder.connectionId,
      }))
    const bound =
      connection?.tenantId === tenant.id.toLowerCase()
        ? connection.teams?.find(({ threadId }) => threadId === team.id)
        : undefined
    if (!holder || !bound) {
      // A retry gets no second answer, on each server. Nobody connected this
      // team, so the row has only a hash and an end: no id of a person, a
      // team or a tenant. Better Auth deletes the rows that expired.
      const id = `teams-answer:${createHash("sha256")
        .update(`${tenant.id}/${channelId}/${mentionId}`)
        .digest("hex")}`
      const [first] = await getSystemDb()
        .insert(verifications)
        .values({
          id,
          identifier: id,
          value: "answered",
          expiresAt: new Date(Date.now() + 60 * 60_000),
        })
        .onConflictDoNothing()
        .returning({ id: verifications.id })
      if (first) {
        const errorLog = detachedErrorLog("teams_webhook.answer")
        // The request does not wait for the answer.
        void writeTeamsMessage({ env, address, text: TEAMS_ANSWER_NOT_BOUND })
          .catch(async (error: unknown) => {
            errorLog.error(
              error instanceof Error ? error : new Error("Unknown error"),
            )
            // Nobody got this answer, so a retry can send it.
            await getSystemDb()
              .delete(verifications)
              .where(eq(verifications.id, id))
          })
          .catch((error: unknown) =>
            errorLog.error(
              error instanceof Error ? error : new Error("Unknown error"),
            ),
          )
      }
      return c.json({}, 200)
    }
    const { orgId, connectionId } = holder
    noteResolvedWebhookConnections([{ orgId, id: connectionId }])
    try {
      await enqueueWorkflow(
        teamsMentionAgent.spec,
        {
          orgId,
          connectionId,
          serviceUrl,
          teamId: bound.id,
          channelId,
          rootId,
          mentionId,
        },
        {
          // The same request again makes no second job. A new mention does.
          idempotencyKey: `teams-mention:${connectionId}:${channelId}:${rootId}:${mentionId}`,
        },
      )
    } catch (error) {
      getLogger().error(
        error instanceof Error ? error : new Error("Unknown error"),
        { step: "teams_mention_agent.enqueue", connectionId },
      )
      // No answer from here: a retry of this request can still start the job.
      return c.json({ error: "Try again later" }, 503)
    }
    return c.json({}, 200)
  })
}
