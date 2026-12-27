"use client"

import { IconBrandOffice } from "@tabler/icons-react"

import {
  fetchSharePointSetup,
  startSharePointOAuth,
} from "../queries/sharepoint-connector"
import {
  type OAuthAccountConnector,
  OAuthAccountSetupDialog,
  type OAuthAccountSetupDialogProps,
} from "./OAuthAccountSetupDialog"

/** The setup of SharePoint: a Microsoft account, then its sites (ADR-090). */
export function SharePointSetupDialog(props: OAuthAccountSetupDialogProps) {
  const connector: OAuthAccountConnector = {
    provider: "sharepoint",
    label: "SharePoint",
    Icon: IconBrandOffice,
    description:
      "Connect a Microsoft account, then select the sites for each Workspace.",
    items: "the sites",
    consent: (
      <>
        <p className="type-body text-muted-foreground">
          Microsoft opens in a new window. Sign in with a work or school
          account. ctxpipe can read only the sites that a SharePoint
          administrator grants to it and that this account can open. The next
          step shows how to grant a site.
        </p>
        <p className="type-body text-muted-foreground">
          <strong className="font-medium text-foreground">
            Everyone in a Workspace can read the sites that you select for it
          </strong>
          , even people who cannot open them in SharePoint.
        </p>
      </>
    ),
    reconnect:
      "Microsoft does not accept the access of this connection any more. Connect again with an account of the same company.",
    docsUrl: "https://docs.ctxpipe.ai/docs/self-hosting/sharepoint",
    connectLabel: "Connect Microsoft account",
    fetchSetup: fetchSharePointSetup,
    startOAuth: startSharePointOAuth,
  }
  return <OAuthAccountSetupDialog connector={connector} {...props} />
}
