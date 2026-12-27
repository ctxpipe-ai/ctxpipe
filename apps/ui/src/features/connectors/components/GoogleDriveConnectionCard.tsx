"use client"

import { IconBrandGoogleDrive } from "@tabler/icons-react"

import { deleteGoogleDriveConnector } from "../queries/google-drive-connector"
import {
  OAuthAccountConnectionCard,
  type OAuthAccountConnectionCardProps,
} from "./OAuthAccountConnectionCard"

/** The Google Drive row on the connectors page. */
export function GoogleDriveConnectionCard(
  props: OAuthAccountConnectionCardProps,
) {
  return (
    <OAuthAccountConnectionCard
      provider="google-drive"
      label="Google Drive"
      Icon={IconBrandGoogleDrive}
      endAccess="To end the access at Google too, remove ctxpipe in the settings of the Google account."
      reconnect="Google does not accept the access of this connection any more. Reconnect the same Google account."
      remove={deleteGoogleDriveConnector}
      {...props}
    />
  )
}
