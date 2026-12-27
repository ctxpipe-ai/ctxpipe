"use client"

import { IconBrandOffice } from "@tabler/icons-react"

import { deleteSharePointConnector } from "../queries/sharepoint-connector"
import {
  OAuthAccountConnectionCard,
  type OAuthAccountConnectionCardProps,
} from "./OAuthAccountConnectionCard"

/** The SharePoint row on the connectors page. */
export function SharePointConnectionCard(
  props: OAuthAccountConnectionCardProps,
) {
  return (
    <OAuthAccountConnectionCard
      provider="sharepoint"
      label="SharePoint"
      Icon={IconBrandOffice}
      endAccess="To end the access at Microsoft too, a SharePoint administrator removes the grant of each site."
      reconnect="Microsoft does not accept the access of this connection any more. Reconnect with an account of the same company."
      remove={deleteSharePointConnector}
      {...props}
    />
  )
}
