import { z } from "zod"

import type { Env } from "../../config/env.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { TeamsSourceScope } from "../../domain/workspace-sources/providers/teams.js"
import { getMicrosoftConnection } from "../../models/microsoft-connector.js"
import { log } from "../../observability/logger.js"
import { MicrosoftRevokedError } from "../microsoft-entra/oauth.js"
import { MicrosoftGraphError } from "../microsoft-graph/request.js"
import { listTeamsChannels, teamsPersonGraph } from "./client.js"
import { teamsChannelRoots } from "./converter.js"

export const TEAMS_NEEDS_RECONNECT =
  "Microsoft does not accept the access of this connection. Reconnect Microsoft Teams on the Connectors page."

/** The frame event of a capture: the channel of the thread. */
const captureEventSchema = z.object({
  teamId: z.string(),
  channelId: z.string(),
})
export type TeamsCaptureEvent = z.infer<typeof captureEventSchema>

/**
 * Why a capture in these channels cannot work. A string: no channel is usable.
 * `okDetail`: some channels are usable. A failure that can go away counts as
 * usable.
 */
async function checkTeamsAccess(input: {
  orgId: string
  connectionId: string
  scope: TeamsSourceScope
  env: Env
}): Promise<string | { okDetail: string } | null> {
  const { orgId, connectionId, scope, env } = input
  const connection = await getMicrosoftConnection(
    { type: "teams", orgId, connectionId },
    env,
  )
  if (connection?.status !== "installed") return TEAMS_NEEDS_RECONNECT
  const graph = teamsPersonGraph(connection, env, { isInteractive: false })
  const problems: string[] = []
  let usable = 0
  for (const team of scope.teams) {
    if (!connection.teams?.some(({ id }) => id === team.id)) {
      problems.push(
        `The team ${team.name} is not connected. An owner of the team must connect it in the source settings`,
      )
      continue
    }
    try {
      const open = new Map(
        (await listTeamsChannels(graph, team.id)).map((channel) => [
          channel.id,
          channel,
        ]),
      )
      for (const { id, name } of team.channels) {
        const channel = open.get(id)
        if (channel && !channel.isArchived) usable += 1
        else
          problems.push(
            channel
              ? `The channel ${name} is archived`
              : `The connected account cannot open the channel ${name}`,
          )
      }
    } catch (error) {
      if (error instanceof MicrosoftRevokedError) return TEAMS_NEEDS_RECONNECT
      if (error instanceof MicrosoftGraphError && error.isNoAccess) {
        problems.push(`The connected account cannot open the team ${team.name}`)
        continue
      }
      usable += team.channels.length
      log.warn({
        step: "teams_source.check_access",
        connectionId,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  if (!problems.length) return null
  const detail = `${problems.join("; ")}.`
  return usable ? { okDetail: detail } : detail
}

export const teamsSourceAdapter: SourceAdapter<TeamsSourceScope> = {
  provider: "teams",
  managedPaths: teamsChannelRoots,
  // A thread cannot be captured again without a person, so a source or a
  // channel that goes away keeps its files (ADR-091, decision 9).
  keepFilesOnRemove: true,
  // A sync reads nothing from Teams. Only a mention captures a thread.
  fetch: async () => ({ files: [], deletePaths: [] }),
  checkAccess: checkTeamsAccess,
  matchesEvent: ({ event, scope }) => {
    const { teamId, channelId } = captureEventSchema.parse(event)
    return scope.teams.some(
      (team) =>
        team.id === teamId && team.channels.some(({ id }) => id === channelId),
    )
  },
}
