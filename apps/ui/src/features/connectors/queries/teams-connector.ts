import { client } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"

export const teamsConnectorKeys = {
  teams: (orgSlug: string, connectionId: string) =>
    ["teams-teams", orgSlug, connectionId] as const,
  channels: (orgSlug: string, connectionId: string, teamId: string) =>
    ["teams-channels", orgSlug, connectionId, teamId] as const,
}

const teamsApi = () => client[":orgSlug"].api.v1.connectors.teams

/** Whether this deployment has a Microsoft Entra app and a Teams bot. */
export async function fetchTeamsSetup(orgSlug: string) {
  const res = await teamsApi().setup.$get({ param: { orgSlug } })
  return readApiJson(res, {
    message: "Failed to load the Microsoft Teams setup",
  })
}

/** With `connectionId`, the flow reconnects that connection. */
export async function startTeamsOAuth(orgSlug: string, connectionId?: string) {
  const res = await teamsApi().oauth.start.$get({
    param: { orgSlug },
    query: connectionId ? { connectionId } : {},
  })
  return readApiJson(res, { message: "Failed to connect Microsoft Teams" })
}

/** The connected teams, and the other teams that the account owns. */
export async function fetchTeams(orgSlug: string, connectionId: string) {
  const res = await teamsApi().teams.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  const { teams } = await readApiJson(res, {
    message: "Failed to load the teams",
  })
  return teams
}

/** Connect a team to this organization. The backend checks its owner. */
export async function connectTeam(
  orgSlug: string,
  connectionId: string,
  teamId: string,
): Promise<void> {
  const res = await teamsApi().teams.$post({
    param: { orgSlug },
    json: { connectionId, teamId },
  })
  await readApiJson(res, { message: "Failed to connect the team" })
}

export async function fetchTeamsChannels(
  orgSlug: string,
  connectionId: string,
  teamId: string,
) {
  const res = await teamsApi().channels.$get({
    param: { orgSlug },
    query: { connectionId, teamId },
  })
  const { channels } = await readApiJson(res, {
    message: "Failed to load the channels",
  })
  return channels
}

export async function deleteTeamsConnector(
  orgSlug: string,
  connectionId: string,
): Promise<void> {
  const res = await teamsApi().$delete({
    param: { orgSlug },
    query: { connectionId },
  })
  await readApiJson(res, {
    message: "Failed to remove the Microsoft Teams connector",
  })
}
