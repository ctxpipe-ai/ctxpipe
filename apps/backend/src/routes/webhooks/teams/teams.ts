import type { OpenAPIHono } from "@hono/zod-openapi"
import { z } from "zod"

import type { AppEnv } from "../../../app/env.js"
import {
  listConnectionDirectoryByMicrosoftTeam,
  microsoftTeamKey,
} from "../../../models/connection-directory.js"
import { getMicrosoftConnectionConfig } from "../../../models/microsoft-connector.js"
import { getLogger } from "../../../observability/logger.js"
import { enqueueWorkflow } from "../../../openworkflow/client.js"
import { teamsMentionAgent } from "../../../openworkflow/workflows/teams-mention-agent.js"
import { microsoftAppOf } from "../../../services/microsoft-entra/oauth.js"
import {
  TEAMS_ANSWER_NEEDS_THREAD,
  TEAMS_ANSWER_NOT_BOUND,
  teamsAnswer,
} from "../../../services/teams/answers.js"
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
 * The mentions that got an answer with no job. Such a mention leaves nothing
 * in the database, so a retry of Teams is known only here, in this process.
 */
const answered = new Map<string, number>()
function isFirstAnswer(key: string): boolean {
  const now = Date.now()
  for (const [old, at] of answered) {
    if (now - at < 10 * 60_000 && answered.size < 10_000) break
    answered.delete(old)
  }
  if (answered.has(key)) return false
  answered.set(key, now)
  return true
}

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
    if (!isMention) return c.json({}, 200)

    // Only a channel has a team. A private chat is not in the scope.
    const { tenant, team, channel } = activity.channelData ?? {}
    const [, channelId, rootId] =
      /^(19:[\w-]{1,100}@thread\.(?:tacv2|skype));messageid=(\d{10,15})$/.exec(
        activity.conversation?.id ?? "",
      ) ?? []
    const mentionId = activity.id ?? ""
    if (
      !tenant ||
      !team ||
      !channelId ||
      !rootId ||
      channelId !== channel?.id ||
      !/^\d{10,15}$/.test(mentionId) ||
      (activity.conversation?.tenantId ?? tenant.id).toLowerCase() !==
        tenant.id.toLowerCase()
    )
      return c.json({}, 200)
    const address: TeamsThreadAddress = { serviceUrl, channelId, rootId }
    /** Answer with no job, after the response, and one time. */
    const answer = (text: string) => {
      if (!isFirstAnswer(`${tenant.id}/${channelId}/${mentionId}`)) return
      void writeTeamsMessage({ env, address, text }).catch((error: unknown) => {
        getLogger().warn("teams_webhook_answer_failed", {
          error: error instanceof Error ? error.message : "Unknown error",
        })
      })
    }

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
      answer(TEAMS_ANSWER_NOT_BOUND)
      return c.json({}, 200)
    }
    const { orgId, connectionId } = holder
    noteResolvedWebhookConnections([{ orgId, id: connectionId }])
    // The first post of a thread has no discussion yet, as in Slack.
    if (mentionId === rootId) {
      answer(TEAMS_ANSWER_NEEDS_THREAD)
      return c.json({}, 200)
    }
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
    ).catch((error: unknown) => {
      getLogger().error(
        error instanceof Error ? error : new Error("Unknown error"),
        { step: "teams_mention_agent.enqueue", connectionId },
      )
      answer(teamsAnswer({ kind: "failed", errorCode: "capture_failed" }))
    })
    return c.json({}, 200)
  })
}
