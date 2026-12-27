"use client"

import { IconBrandTeams } from "@tabler/icons-react"

import { deleteTeamsConnector } from "../queries/teams-connector"
import {
  OAuthAccountConnectionCard,
  type OAuthAccountConnectionCardProps,
} from "./OAuthAccountConnectionCard"

/** The Microsoft Teams row on the connectors page. */
export function TeamsConnectionCard(props: OAuthAccountConnectionCardProps) {
  return (
    <OAuthAccountConnectionCard
      provider="teams"
      label="Microsoft Teams"
      Icon={IconBrandTeams}
      endAccess="To end the access at Microsoft too, remove the ctxpipe app from each team in Teams, and remove ctxpipe at myapps.microsoft.com."
      reconnect="Microsoft does not accept the access of this connection any more. Reconnect with an account of the same company."
      remove={deleteTeamsConnector}
      {...props}
    />
  )
}
