import { IconLock } from "@tabler/icons-react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type { TeamsSourceScope } from "backend/domain/workspace-sources/providers/teams"

import { Button } from "@/components/ui/Button"
import { Checkbox } from "@/components/ui/Checkbox"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { useSkeletonHold } from "@/components/ui/Skeleton"
import {
  connectTeam,
  fetchTeamsChannels,
  teamsConnectorKeys,
} from "@/features/connectors/queries/teams-connector"
import { retryQuery } from "@/lib/api-result"

import { ScopeListSkeleton } from "./ScopeListSkeleton"

type SelectedChannel = TeamsSourceScope["teams"][number]["channels"][number]

export const teamsErrorMessage = (error: unknown) =>
  error instanceof Error
    ? error.message
    : "Could not load Microsoft Teams. Try again."

/** One team: the action that connects it, or its channels. */
export function TeamsTeamRow(props: {
  orgSlug: string
  connectionId: string
  team: { id: string; name: string; isBound: boolean; isGone: boolean }
  /** Lower case. */
  filter: string
  selected: SelectedChannel[]
  onChange: (channels: SelectedChannel[]) => void
}) {
  const { orgSlug, connectionId, team, filter, selected, onChange } = props
  const queryClient = useQueryClient()
  const connect = useMutation({
    mutationFn: () => connectTeam(orgSlug, connectionId, team.id),
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: teamsConnectorKeys.teams(orgSlug, connectionId),
      }),
  })
  const channelsQuery = useQuery({
    queryKey: teamsConnectorKeys.channels(orgSlug, connectionId, team.id),
    queryFn: () => fetchTeamsChannels(orgSlug, connectionId, team.id),
    enabled: team.isBound,
    retry: retryQuery,
  })
  const loading = useSkeletonHold(team.isBound && channelsQuery.isPending)
  const listed = channelsQuery.data ?? []
  const isSelected = (id: string) =>
    selected.some((channel) => channel.id === id)
  // A selected channel stays in the list, so the user can always clear it.
  const channels = [
    ...selected
      .filter(({ id }) => !listed.some((channel) => channel.id === id))
      .map((channel) => ({ ...channel, isPrivate: false })),
    ...listed.filter(
      ({ id, name }) => isSelected(id) || name.toLowerCase().includes(filter),
    ),
  ]
  const error = connect.error ?? channelsQuery.error

  return (
    <li className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-4">
        <span className="type-body min-w-0 wrap-anywhere font-medium text-foreground">
          {team.name}
        </span>
        {team.isBound || team.isGone ? null : (
          <Button
            variant="secondary"
            aria-label={`Connect team ${team.name}`}
            isPending={connect.isPending}
            onPress={() => connect.mutate()}
          >
            Connect team
          </Button>
        )}
      </div>
      {team.isGone ? (
        <p className="type-body text-muted-foreground">
          The connected account does not own this team, so a mention in it saves
          nothing. Clear the channels below to remove them from this source, or
          make the account an owner of the team in Teams.
        </p>
      ) : null}
      {loading ? (
        <ScopeListSkeleton label={`Loading the channels of ${team.name}`} />
      ) : channels.length ? (
        <ul
          aria-label={`Channels of ${team.name}`}
          className="flex flex-col gap-2"
        >
          {channels.map(({ id, name, isPrivate }) => (
            <li key={id}>
              <Checkbox
                className="min-w-0"
                isSelected={isSelected(id)}
                onChange={(isOn) =>
                  onChange(
                    isOn
                      ? [...selected, { id, name }]
                      : selected.filter((channel) => channel.id !== id),
                  )
                }
              >
                <span className="flex min-w-0 items-center gap-1">
                  <span className="truncate">{name}</span>
                  {isPrivate ? (
                    <IconLock
                      aria-label="Private"
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                  ) : null}
                </span>
              </Checkbox>
            </li>
          ))}
        </ul>
      ) : team.isBound && !error ? (
        <p className="type-body text-muted-foreground">
          {listed.length
            ? "No channels match the filter."
            : "The connected account cannot open a channel of this team."}
        </p>
      ) : null}
      {error ? (
        <InlineAlert variant="error">{teamsErrorMessage(error)}</InlineAlert>
      ) : null}
    </li>
  )
}
