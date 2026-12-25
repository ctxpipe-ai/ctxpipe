import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/**
 * The most channels in one Slack source. The sync reads the history of each
 * channel, and Slack limits `conversations.history` calls in each minute
 * (Tier 3). A team source selects far fewer channels.
 */
export const SLACK_SOURCE_MAX_CHANNELS = 100

/**
 * A Slack public (`C…`) or private (`G…`) channel id. Direct messages are
 * not sources (ADR-025). The id is also a path segment, so it holds only
 * capital letters and digits.
 */
export const SLACK_CHANNEL_ID_PATTERN = "[CG][A-Z0-9]{2,31}"

const slackChannelId = z
  .string()
  .regex(
    new RegExp(`^${SLACK_CHANNEL_ID_PATTERN}$`),
    "Use a Slack channel id, for example C0123ABCD",
  )

export const slackScopeSchema = z.object({
  /** The channel ids of the source. Names change; ids stay. */
  channels: z
    .array(slackChannelId)
    .min(1, "Select at least one channel")
    .max(
      SLACK_SOURCE_MAX_CHANNELS,
      `Select at most ${SLACK_SOURCE_MAX_CHANNELS} Slack channels`,
    )
    .refine((ids) => new Set(ids).size === ids.length, {
      message: "Each channel must occur one time",
    }),
})

export type SlackSourceScope = z.infer<typeof slackScopeSchema>

export function summarizeSlackScope(scope: SlackSourceScope): string {
  const n = scope.channels.length
  return `${n} Slack ${n === 1 ? "channel" : "channels"}`
}

/** The Slack source scope: a set of channels of the Slack team. */
export const slackSourceScope: SourceScopeDefinition<
  Record<string, unknown>,
  "slack"
> = {
  connectionType: "slack",
  syncsContent: false,
  label: "Slack",
  schema: slackScopeSchema,
  // The frame calls summarize only with a scope that the schema accepted.
  summarize: (scope) => summarizeSlackScope(scope as SlackSourceScope),
}
