import { IconBrandTeams, IconLock } from "@tabler/icons-react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  type TeamsSourceScope,
  teamsSourceScopeSchema,
} from "backend/domain/workspace-sources/providers/teams"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { Checkbox } from "@/components/ui/Checkbox"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { SearchField } from "@/components/ui/SearchField"
import { useSkeletonHold } from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import {
  connectTeam,
  fetchTeams,
  fetchTeamsChannels,
  teamsConnectorKeys,
} from "@/features/connectors/queries/teams-connector"
import { ApiError, retryQuery } from "@/lib/api-result"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { ScopeLimitAlert } from "./ScopeLimitAlert"
import { ScopeListBox } from "./ScopeListBox"
import { ScopeListSkeleton } from "./ScopeListSkeleton"

type SelectedTeam = TeamsSourceScope["teams"][number]
type SelectedChannel = SelectedTeam["channels"][number]

const messageOf = (error: unknown) =>
  error instanceof Error
    ? error.message
    : "Could not load Microsoft Teams. Try again."

/**
 * Select the Microsoft Teams channels where a mention saves a thread. A team
 * shows its channels after its owner connected it to this organization.
 */
export function TeamsScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  const [selected, setSelected] = useState<SelectedTeam[]>(() => {
    const initial = teamsSourceScopeSchema.safeParse(initialScope)
    return initial.success ? initial.data.teams : []
  })
  const [filter, setFilter] = useState("")
  const teamsQuery = useQuery({
    queryKey: teamsConnectorKeys.teams(orgSlug, connectionId),
    queryFn: () => fetchTeams(orgSlug, connectionId),
    retry: retryQuery,
  })
  const loading = useSkeletonHold(teamsQuery.isPending)
  const found = teamsQuery.data ?? []
  // A team that the account does not own now stays, so the user can clear it.
  const teams = [
    ...selected
      .filter(({ id }) => !found.some((team) => team.id === id))
      .map(({ id, name }) => ({ id, name, isBound: false, isGone: true })),
    ...found.map((team) => ({ ...team, isGone: false })),
  ]
  const update = (
    team: { id: string; name: string },
    channels: SelectedChannel[],
  ) => {
    const isKnown = selected.some(({ id }) => id === team.id)
    const next = (
      isKnown
        ? selected.map((item) =>
            item.id === team.id ? { ...item, channels } : item,
          )
        : [...selected, { id: team.id, name: team.name, channels }]
    ).filter((item) => item.channels.length > 0)
    setSelected(next)
    const parsed = teamsSourceScopeSchema.safeParse({ teams: next })
    onChange(parsed.success ? parsed.data : null)
  }
  const heading = label ? `Teams channels for ${label}` : "Teams channels"

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock
        size="step"
        title={heading}
        description="Mention the ctxpipe app in a thread of a selected channel to save that thread. A team owner must first add the app to the team in Teams."
      />
      {teams.some(({ isBound }) => isBound) ? (
        <SearchField
          aria-label={`Filter Teams channels for ${label ?? "this source"}`}
          placeholder="Filter channels"
          value={filter}
          onChange={setFilter}
        />
      ) : null}
      {loading || teams.length ? (
        <ScopeListBox>
          {loading ? (
            <ScopeListSkeleton label="Loading teams" />
          ) : (
            <ul aria-label="Teams" className="flex flex-col gap-4">
              {teams.map((team) => (
                <TeamRow
                  key={team.id}
                  orgSlug={orgSlug}
                  connectionId={connectionId}
                  team={team}
                  filter={filter.trim().toLowerCase()}
                  selected={
                    selected.find(({ id }) => id === team.id)?.channels ?? []
                  }
                  onChange={(channels) => update(team, channels)}
                />
              ))}
            </ul>
          )}
        </ScopeListBox>
      ) : teamsQuery.isError ? null : (
        <InlineAlert variant="warning" title="No teams found">
          The connected account does not own a team. Make it an owner of the
          team in Teams, then open this step again. Or connect the account of an
          owner.
        </InlineAlert>
      )}
      {teamsQuery.isError ? (
        <InlineAlert
          variant="error"
          actions={
            // A refused access needs a reconnect, and a retry cannot help.
            teamsQuery.error instanceof ApiError &&
            teamsQuery.error.status === 400 ? undefined : (
              <Button
                variant="secondary"
                onPress={() => void teamsQuery.refetch()}
              >
                Retry
              </Button>
            )
          }
        >
          {messageOf(teamsQuery.error)}
        </InlineAlert>
      ) : !loading && teams.length > 0 && selected.length === 0 ? (
        <p className="type-body text-muted-foreground">
          {teams.some(({ isBound }) => isBound)
            ? "Select at least one channel."
            : "Connect a team to see its channels. A team can be connected to one ctxpipe organization."}
        </p>
      ) : null}
      <ScopeLimitAlert
        schema={teamsSourceScopeSchema}
        scope={{ teams: selected }}
      />
    </section>
  )
}

/** One team: the action that connects it, or its channels. */
function TeamRow(props: {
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
        <InlineAlert variant="error">{messageOf(error)}</InlineAlert>
      ) : null}
    </li>
  )
}

/** Microsoft Teams source UI: the channels of the connected teams. */
export const teamsSourceUi: SourceProviderUi = {
  Icon: IconBrandTeams,
  ScopeEditor: TeamsScopeEditor,
}
