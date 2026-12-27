import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/** The most channels in one Microsoft Teams source, in all its teams. */
export const TEAMS_SOURCE_MAX_CHANNELS = 100

/**
 * The id of a Teams channel, for example `19:0a1b2c@thread.tacv2`. Its middle
 * part is also the folder of the channel, so it holds only characters that are
 * safe in a path.
 */
const CHANNEL_ID = /^19:([A-Za-z0-9_-]{1,100})@thread\.(?:tacv2|skype)$/

/** The unique part of a channel id, or null when it is not a channel id. */
export const teamsChannelKey = (channelId: string): string | null =>
  CHANNEL_ID.exec(channelId)?.[1] ?? null

/** The id of a Teams message: its time in milliseconds. */
export const TEAMS_MESSAGE_ID = /^\d{10,15}$/

const isUnique = (items: readonly string[]) =>
  new Set(items).size === items.length

/** A name only helps the reader of the source file. The id decides. */
const nameSchema = z.string().trim().min(1).max(100)

export const teamsSourceScopeSchema = z
  .object({
    teams: z
      .array(
        z
          .object({
            /** The id of the team, which is the id of its Entra group. */
            id: z
              .string()
              .regex(
                /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
                "Use the id of a team of Microsoft Teams",
              ),
            name: nameSchema,
            channels: z
              .array(
                z
                  .object({
                    id: z
                      .string()
                      .regex(CHANNEL_ID, "Use the id of a Teams channel"),
                    name: nameSchema,
                  })
                  .strict(),
              )
              .min(1, "Select at least one channel of each team"),
          })
          .strict(),
      )
      .min(1, "Select at least one Teams channel")
      .refine(
        (teams) => isUnique(teams.map((team) => team.id)),
        "List each team one time",
      )
      .refine(
        (teams) =>
          isUnique(teams.flatMap((team) => team.channels.map(({ id }) => id))),
        "List each channel one time",
      )
      .refine(
        (teams) =>
          teams.reduce((count, team) => count + team.channels.length, 0) <=
          TEAMS_SOURCE_MAX_CHANNELS,
        `Select at most ${TEAMS_SOURCE_MAX_CHANNELS} Teams channels`,
      ),
  })
  .strict()

export type TeamsSourceScope = z.infer<typeof teamsSourceScopeSchema>

/** The Microsoft Teams source scope: the channels where a capture is allowed. */
export const teamsSourceScope: SourceScopeDefinition<
  TeamsSourceScope,
  "teams"
> = {
  connectionType: "teams",
  // The bot captures a thread on a mention. A sync reads nothing.
  syncsContent: false,
  label: "Microsoft Teams",
  schema: teamsSourceScopeSchema,
  summarize: ({ teams }) => {
    const count = teams.reduce((sum, team) => sum + team.channels.length, 0)
    return `${count} Teams ${count === 1 ? "channel" : "channels"}`
  },
}
