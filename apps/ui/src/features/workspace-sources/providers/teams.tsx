import { IconBrandTeams } from "@tabler/icons-react"
import { useQuery } from "@tanstack/react-query"
import {
  type TeamsSourceScope,
  teamsSourceScopeSchema,
} from "backend/domain/workspace-sources/providers/teams"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { SearchField } from "@/components/ui/SearchField"
import { useSkeletonHold } from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import {
  fetchTeams,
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
import { teamsErrorMessage, TeamsTeamRow } from "./TeamsTeamRow"

type SelectedTeam = TeamsSourceScope["teams"][number]
type SelectedChannel = SelectedTeam["channels"][number]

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
                <TeamsTeamRow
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
          {teamsErrorMessage(teamsQuery.error)}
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

/** Microsoft Teams source UI: the channels of the connected teams. */
export const teamsSourceUi: SourceProviderUi = {
  Icon: IconBrandTeams,
  ScopeEditor: TeamsScopeEditor,
}
