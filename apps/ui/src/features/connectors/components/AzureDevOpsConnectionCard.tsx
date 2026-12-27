"use client"

import { IconBrandAzure } from "@tabler/icons-react"

import { deleteAzureDevOpsConnector } from "../queries/azure-devops-connector"
import {
  OAuthAccountConnectionCard,
  type OAuthAccountConnectionCardProps,
} from "./OAuthAccountConnectionCard"

/** The Azure DevOps row on the connectors page. */
export function AzureDevOpsConnectionCard(
  props: OAuthAccountConnectionCardProps,
) {
  return (
    <OAuthAccountConnectionCard
      provider="azure-devops"
      label="Azure DevOps"
      Icon={IconBrandAzure}
      endAccess="To end the access at Microsoft too, remove ctxpipe at myapps.microsoft.com."
      reconnect="Microsoft does not accept the access of this connection any more. Reconnect with an account of the same company."
      remove={deleteAzureDevOpsConnector}
      {...props}
    />
  )
}
