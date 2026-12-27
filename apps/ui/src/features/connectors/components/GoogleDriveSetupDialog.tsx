"use client"

import { IconBrandGoogleDrive } from "@tabler/icons-react"

import {
  fetchGoogleDriveSetup,
  startGoogleDriveOAuth,
} from "../queries/google-drive-connector"
import {
  type OAuthAccountConnector,
  OAuthAccountSetupDialog,
  type OAuthAccountSetupDialogProps,
} from "./OAuthAccountSetupDialog"

/** The setup of Google Drive: a Google account, then the picked files (ADR-086). */
export function GoogleDriveSetupDialog(props: OAuthAccountSetupDialogProps) {
  const connector: OAuthAccountConnector = {
    provider: "google-drive",
    label: "Google Drive",
    Icon: IconBrandGoogleDrive,
    description:
      "Connect a Google account, then pick the files for each Workspace.",
    items: "the files",
    consent: (
      <>
        <p className="type-body text-muted-foreground">
          Google opens in a new window. ctxpipe gets access only to the files
          that you pick in the next step, and it only reads them.
        </p>
        <p className="type-body text-muted-foreground">
          <strong className="font-medium text-foreground">
            Everyone in a Workspace can read the files that you pick for it
          </strong>
          , even people who cannot open them in Google Drive.
        </p>
      </>
    ),
    reconnect:
      "Google does not accept the access of this connection any more. Connect again with the same Google account.",
    docsUrl: "https://docs.ctxpipe.ai/docs/self-hosting/google-drive",
    connectLabel: "Connect Google account",
    fetchSetup: fetchGoogleDriveSetup,
    startOAuth: startGoogleDriveOAuth,
  }
  return <OAuthAccountSetupDialog connector={connector} {...props} />
}
