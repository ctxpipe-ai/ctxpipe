"use client"

import { IconBrandAzure } from "@tabler/icons-react"

import {
  fetchAzureDevOpsSetup,
  startAzureDevOpsOAuth,
} from "../queries/azure-devops-connector"
import {
  type OAuthAccountConnector,
  OAuthAccountSetupDialog,
  type OAuthAccountSetupDialogProps,
} from "./OAuthAccountSetupDialog"

/** The setup of Azure DevOps: a Microsoft account, then its projects (ADR-089). */
export function AzureDevOpsSetupDialog(props: OAuthAccountSetupDialogProps) {
  const connector: OAuthAccountConnector = {
    provider: "azure-devops",
    label: "Azure DevOps",
    Icon: IconBrandAzure,
    description:
      "Connect a Microsoft account, then select the projects for each Workspace.",
    items: "the projects",
    consent: (
      <>
        <p className="type-body text-muted-foreground">
          Microsoft opens in a new window. Sign in with a work or school
          account. ctxpipe can read each project that this account can open, and
          it changes nothing in Azure DevOps.
        </p>
        <p className="type-body text-muted-foreground">
          <strong className="font-medium text-foreground">
            Everyone in a Workspace can read the projects that you select for it
          </strong>
          , even people who cannot open them in Azure DevOps.
        </p>
      </>
    ),
    reconnect:
      "Microsoft does not accept the access of this connection any more. Connect again with an account of the same company.",
    docsUrl: "https://docs.ctxpipe.ai/docs/self-hosting/azure-devops",
    connectLabel: "Connect Microsoft account",
    fetchSetup: fetchAzureDevOpsSetup,
    startOAuth: startAzureDevOpsOAuth,
  }
  return <OAuthAccountSetupDialog connector={connector} {...props} />
}
