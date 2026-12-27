"use client"

import { IconBrandTeams } from "@tabler/icons-react"

import { fetchTeamsSetup, startTeamsOAuth } from "../queries/teams-connector"
import {
  type OAuthAccountConnector,
  OAuthAccountSetupDialog,
  type OAuthAccountSetupDialogProps,
} from "./OAuthAccountSetupDialog"

/**
 * The setup of Microsoft Teams: the account of a team owner, then the teams
 * and their channels (ADR-091).
 */
export function TeamsSetupDialog(props: OAuthAccountSetupDialogProps) {
  const connector: OAuthAccountConnector = {
    provider: "teams",
    label: "Microsoft Teams",
    Icon: IconBrandTeams,
    description:
      "Mention the ctxpipe app in a thread to save that thread in a Workspace.",
    items: "the channels",
    consent: (
      <>
        <p className="type-body text-muted-foreground">
          Microsoft opens in a new window. Sign in with a work or school account
          that owns the teams. ctxpipe reads the names of these teams and their
          channels.
        </p>
        <p className="type-body text-muted-foreground">
          <strong className="font-medium text-foreground">
            Everyone in a Workspace can read the threads that are saved in it
          </strong>
          , even people who cannot open the channel in Teams. An attached file
          is saved only as its name and link.
        </p>
        <p className="type-body text-muted-foreground">
          <strong className="font-medium text-foreground">
            Teams sends every message of a team to an app that can read threads
          </strong>
          . ctxpipe ignores each message that does not mention it, and stores
          nothing from it. This starts when a team owner adds the app to the
          team.
        </p>
      </>
    ),
    reconnect:
      "Microsoft does not accept the access of this connection any more. Connect again with an account of the same company.",
    docsUrl: "https://docs.ctxpipe.ai/docs/self-hosting/teams",
    connectLabel: "Connect Microsoft account",
    fetchSetup: fetchTeamsSetup,
    startOAuth: startTeamsOAuth,
  }
  return <OAuthAccountSetupDialog connector={connector} {...props} />
}
