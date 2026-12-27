import { z } from "zod"

import type { Env } from "../../config/env.js"
import { assertNotInOrgDbContext } from "../../db/client.js"
import { readBoundedJson } from "../connectors/bounded-json.js"
import {
  microsoftAppOf,
  requestMicrosoftAppToken,
} from "../microsoft-entra/oauth.js"
import { teamsProvider } from "./client.js"

/*
 * The messages of the bot, with the Bot Connector REST API
 * (https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-api-reference).
 */

/**
 * The hosts that Microsoft documents for Teams in the public cloud and in GCC
 * (https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/send-proactive-messages).
 * The other clouds of the US government have their own sign-in, which ctxpipe
 * does not support.
 */
const SERVICE_HOSTS = new Set([
  "smba.trafficmanager.net",
  "smba.infra.gcc.teams.microsoft.com",
])

/** A service URL without its last `/`, or null when it is not of Teams. */
export function teamsServiceUrl(value: string): string | null {
  if (!URL.canParse(value)) return null
  const url = new URL(value)
  const isTeams =
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    SERVICE_HOSTS.has(url.hostname)
  return isTeams ? url.href.replace(/\/+$/, "") : null
}

/** Where the bot writes: one thread of one channel. */
export type TeamsThreadAddress = {
  serviceUrl: string
  channelId: string
  rootId: string
}

/** The message holds no text from Microsoft. */
export class TeamsBotError extends Error {
  constructor(readonly status: number) {
    super(`The Teams bot request failed (${status})`)
    this.name = "TeamsBotError"
  }
}

let cachedToken:
  | { app: string; accessToken: string; expiresAt: number }
  | undefined

async function botToken(env: Env): Promise<string> {
  const app = microsoftAppOf(teamsProvider, env)
  const tenantId = env.MICROSOFT_TEAMS_BOT_TENANT_ID
  if (!app || !tenantId) throw new Error("Microsoft Teams is not configured")
  const key = `${app.clientId}/${tenantId}`
  if (
    cachedToken?.app === key &&
    cachedToken.expiresAt - 5 * 60_000 > Date.now()
  )
    return cachedToken.accessToken
  const token = await requestMicrosoftAppToken({
    app,
    tenantId,
    resource: "https://api.botframework.com",
  })
  cachedToken = { app: key, ...token }
  return token.accessToken
}

/** The statuses that Microsoft asks to try again. */
const RETRY_STATUSES = [412, 429, 502, 503, 504]

/**
 * Write a message into a thread, or change the message `activityId` of the
 * bot. It returns the id of the message.
 */
export async function writeTeamsMessage(input: {
  env: Env
  address: TeamsThreadAddress
  /** Markdown. */
  text: string
  activityId?: string
}): Promise<string | null> {
  assertNotInOrgDbContext()
  const { env, address, activityId } = input
  const serviceUrl = teamsServiceUrl(address.serviceUrl)
  if (!serviceUrl) throw new Error("The service URL is not a URL of Teams")
  const conversation = `${address.channelId};messageid=${address.rootId}`
  const url = `${serviceUrl}/v3/conversations/${encodeURIComponent(conversation)}/activities${activityId ? `/${encodeURIComponent(activityId)}` : ""}`
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, {
      method: activityId ? "PUT" : "POST",
      headers: {
        authorization: `Bearer ${await botToken(env)}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: "message",
        from: { id: `28:${env.MICROSOFT_ENTRA_CLIENT_ID}` },
        conversation: { id: conversation },
        textFormat: "markdown",
        text: input.text,
      }),
      // A redirect must not take the token to another host.
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    })
    if (response.ok) {
      const { id } = z
        .object({ id: z.string().min(1).nullable().catch(null) })
        .catch({ id: null })
        .parse(await readBoundedJson(response, 64 * 1024).catch(() => null))
      return id ?? activityId ?? null
    }
    void response.body?.cancel().catch(() => {})
    const canRetry =
      RETRY_STATUSES.includes(response.status) || response.status === 401
    if (response.status === 401) cachedToken = undefined
    const wait = (Number(response.headers.get("retry-after")) || 0) * 1000
    if (!canRetry || attempt >= 3 || wait > 60_000)
      throw new TeamsBotError(response.status)
    await new Promise((resolve) =>
      setTimeout(resolve, wait || 2 ** attempt * 1000 + Math.random() * 500),
    )
  }
}
