import { z } from "zod"

import type { Env } from "../../config/env.js"
import {
  TEAMS_MESSAGE_ID,
  teamsChannelKey,
} from "../../domain/workspace-sources/providers/teams.js"
import type { BoundTeam } from "../../lib/connection-config.js"
import type { MicrosoftConnection } from "../../models/microsoft-connector.js"
import { withoutEmailAddresses } from "../connectors/customer-text.js"
import { withMicrosoftToken } from "../microsoft-entra/access.js"
import {
  type MicrosoftProvider,
  microsoftAppOf,
  requestMicrosoftAppToken,
} from "../microsoft-entra/oauth.js"
import {
  GraphListTooLongError,
  graphPages,
  graphUrl,
  type MicrosoftGraph,
  readGraph,
} from "../microsoft-graph/request.js"

const GRAPH_RESOURCE = "https://graph.microsoft.com"

/**
 * The sign-in of Microsoft Teams (ADR-091). It proves which teams the person
 * owns, and it lists their channels. It gives no access to a message. An
 * administrator of the tenant does not have to approve these permissions
 * (https://learn.microsoft.com/en-us/graph/permissions-reference).
 */
export const teamsProvider: MicrosoftProvider = {
  type: "teams",
  label: "Microsoft Teams",
  resource: GRAPH_RESOURCE,
  permissions: ["User.Read", "Team.ReadBasic.All", "Channel.ReadBasic.All"],
  isConfigured: (env) => Boolean(env.MICROSOFT_TEAMS_BOT_TENANT_ID),
}

/** Microsoft Graph as the person who connected. */
export const teamsPersonGraph = (
  connection: MicrosoftConnection,
  env: Env,
  opts: { isInteractive: boolean },
): MicrosoftGraph => ({
  withToken: (call) => withMicrosoftToken(teamsProvider, connection, env, call),
  isInteractive: opts.isInteractive,
  pausedUntil: 0,
})

/**
 * Microsoft Graph as the app, in one tenant. The app can read the messages
 * only of the teams whose owner installed it with `ChannelMessage.Read.Group`
 * (https://learn.microsoft.com/en-us/microsoftteams/platform/graph-api/rsc/resource-specific-consent).
 */
export function teamsAppGraph(env: Env, tenantId: string): MicrosoftGraph {
  const app = microsoftAppOf(teamsProvider, env)
  if (!app) throw new Error("Microsoft Teams is not configured")
  let token: Promise<{ accessToken: string }> | undefined
  return {
    withToken: async (call) => {
      token ??= requestMicrosoftAppToken({
        app,
        tenantId,
        resource: GRAPH_RESOURCE,
      })
      return call((await token).accessToken)
    },
    isInteractive: false,
    pausedUntil: 0,
  }
}

const pageOf = <T extends z.ZodType>(item: T) =>
  z.object({ value: z.array(item), "@odata.nextLink": z.string().optional() })

/** Each item of a list. The schema of a page comes from {@link pageOf}. */
async function listAll<T>(
  graph: MicrosoftGraph,
  schema: z.ZodType<{ value: T[]; "@odata.nextLink"?: string | undefined }>,
  url: string,
): Promise<T[]> {
  const items: T[] = []
  for await (const page of graphPages(graph, schema, url))
    items.push(...page.value)
  return items
}

/** The name of a team or a channel. A source file in Git holds it. */
const nameOf = (displayName: string, fallback: string) =>
  withoutEmailAddresses(displayName).trim().slice(0, 100).trim() || fallback

const ownedObjectSchema = z.object({
  id: z.string(),
  "@odata.type": z.string().optional(),
})
const teamSchema = z.object({ id: z.string(), displayName: z.string() })

/**
 * The teams that the person owns. `User.Read` gives only the type and the id of
 * each owned object, and the id of a team is the id of its group
 * (https://learn.microsoft.com/en-us/graph/api/user-list-ownedobjects,
 * https://learn.microsoft.com/en-us/graph/api/resources/team).
 */
export async function listOwnedTeams(
  graph: MicrosoftGraph,
): Promise<Array<{ id: string; name: string }>> {
  const owned = new Set(
    (
      await listAll(
        graph,
        pageOf(ownedObjectSchema),
        graphUrl(["me", "ownedObjects"]),
      )
    )
      .filter((object) => object["@odata.type"] === "#microsoft.graph.group")
      .map(({ id }) => id.toLowerCase()),
  )
  const joined = await listAll(
    graph,
    pageOf(teamSchema),
    graphUrl(["me", "joinedTeams"]),
  )
  return joined
    .map(({ id, displayName }) => ({
      id: id.toLowerCase(),
      name: nameOf(displayName, "Team"),
    }))
    .filter(({ id }) => owned.has(id))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * A team as a bot request names it: with the id of its General channel
 * (https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/get-teams-context).
 */
export async function readTeamToBind(
  graph: MicrosoftGraph,
  team: { id: string; name: string },
): Promise<BoundTeam> {
  const { id } = await readGraph(
    graph,
    z.object({ id: z.string() }),
    graphUrl(["teams", team.id, "primaryChannel"]),
  )
  if (!teamsChannelKey(id))
    throw new Error("Microsoft gave a General channel with an unknown id")
  return { ...team, threadId: id }
}

const channelSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  membershipType: z.string().nullish(),
  isArchived: z.boolean().nullish(),
})

/** The channels of a team that the person can open. */
export async function listTeamsChannels(
  graph: MicrosoftGraph,
  teamId: string,
): Promise<
  Array<{ id: string; name: string; isPrivate: boolean; isArchived: boolean }>
> {
  const channels = await listAll(
    graph,
    pageOf(channelSchema),
    graphUrl(["teams", teamId, "channels"]),
  )
  return channels
    .filter(({ id }) => teamsChannelKey(id))
    .map((channel) => ({
      id: channel.id,
      name: nameOf(channel.displayName, "Channel"),
      isPrivate: (channel.membershipType ?? "standard") !== "standard",
      isArchived: channel.isArchived === true,
    }))
}

const messageSchema = z.object({
  /** The time of the message in milliseconds. It is also a path segment. */
  id: z.string().regex(TEAMS_MESSAGE_ID),
  messageType: z.string(),
  createdDateTime: z.string(),
  lastModifiedDateTime: z.string().nullish(),
  deletedDateTime: z.string().nullish(),
  subject: z.string().nullish(),
  webUrl: z.string().nullish(),
  from: z
    .object({
      user: z.object({ displayName: z.string().nullish() }).nullish(),
      application: z
        .object({ id: z.string().nullish(), displayName: z.string().nullish() })
        .nullish(),
    })
    .nullish(),
  body: z
    .object({ contentType: z.string(), content: z.string().nullish() })
    .nullish(),
  mentions: z
    .array(
      z.object({
        mentioned: z
          .object({
            application: z.object({ id: z.string().nullish() }).nullish(),
          })
          .nullish(),
      }),
    )
    .nullish(),
  attachments: z
    .array(
      z.object({
        contentType: z.string().nullish(),
        contentUrl: z.string().nullish(),
        name: z.string().nullish(),
      }),
    )
    .nullish(),
})
export type TeamsMessage = z.infer<typeof messageSchema>

/** One thread of a channel. The id of its first message names it. */
export type TeamsThread = { teamId: string; channelId: string; rootId: string }

export const teamsMessageSegments = (
  input: TeamsThread & {
    /** Not set for the first message of the thread. */
    replyId?: string
  },
) => [
  "teams",
  input.teamId,
  "channels",
  input.channelId,
  "messages",
  input.rootId,
  ...(input.replyId ? ["replies", input.replyId] : []),
]

/**
 * One thread: its first message and its replies, in the order of time. A
 * thread above the size or the time limit of a list keeps the replies that
 * came before the limit. The documentation gives no order for them.
 * https://learn.microsoft.com/en-us/graph/api/chatmessage-list-replies
 */
export async function readTeamsThread(
  graph: MicrosoftGraph,
  thread: TeamsThread,
): Promise<{ root: TeamsMessage; messages: TeamsMessage[]; isCut: boolean }> {
  const segments = teamsMessageSegments(thread)
  const root = await readGraph(graph, messageSchema, graphUrl(segments))
  const replies: TeamsMessage[] = []
  let isCut = false
  try {
    for await (const page of graphPages(
      graph,
      pageOf(messageSchema),
      graphUrl([...segments, "replies"], { $top: "50" }),
    ))
      replies.push(...page.value)
  } catch (error) {
    if (!(error instanceof GraphListTooLongError)) throw error
    isCut = true
  }
  replies.sort((a, b) => Number(a.id) - Number(b.id))
  return { root, messages: [root, ...replies], isCut }
}

/** One reply, for a mention that the list of replies does not have yet. */
export const readTeamsReply = (
  graph: MicrosoftGraph,
  reply: TeamsThread & { replyId: string },
) => readGraph(graph, messageSchema, graphUrl(teamsMessageSegments(reply)))
