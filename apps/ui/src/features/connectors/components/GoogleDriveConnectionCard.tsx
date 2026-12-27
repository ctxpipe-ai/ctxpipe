"use client"

import { IconBrandGoogleDrive } from "@tabler/icons-react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

import { ConnectorUsedIn } from "@/features/workspace-sources/ConnectorUsedIn"
import { useConnectorSync } from "@/features/workspace-sources/useConnectorSync"

import { resolveConnectorHealth } from "../connectorHealth"
import { deleteGoogleDriveConnector } from "../queries/google-drive-connector"
import {
  type OrgConnectionListItem,
  orgConnectionsKeys,
} from "../queries/org-connections"
import { ConnectorListItem, connectorDash } from "./ConnectorListItem"

type GoogleDriveConnectionCardProps = {
  orgSlug: string
  connection: OrgConnectionListItem
  /** The catalog Fix marks the card for a moment. */
  marked?: boolean
  onOpenSetup: () => void
}

/**
 * The Google Drive row on the connectors page. It shows the connection health
 * and the next setup action, and lets an admin remove the connection. It tells
 * the admin when Google ended the access, and its action opens the Google
 * Drive setup dialog.
 */
export function GoogleDriveConnectionCard({
  orgSlug,
  connection,
  marked,
  onOpenSetup,
}: GoogleDriveConnectionCardProps) {
  const queryClient = useQueryClient()
  const connectionId = connection.id
  const removeMutation = useMutation({
    mutationFn: () => deleteGoogleDriveConnector(orgSlug, connectionId),
    onSuccess: async () => {
      toast.success("Google Drive connector removed.")
      await queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const sync = useConnectorSync({
    orgSlug,
    connectionId,
    provider: "google-drive",
  })
  const isRevoked = connection.status === "needs_reconnect"

  return (
    <ConnectorListItem
      connectionId={connectionId}
      marked={marked}
      usedIn={
        <ConnectorUsedIn
          orgSlug={orgSlug}
          connectionId={connectionId}
          provider="google-drive"
        />
      }
      sync={sync}
      name="Google Drive"
      icon={<IconBrandGoogleDrive className="size-5 text-foreground" />}
      health={resolveConnectorHealth({
        installationStatus: isRevoked ? "revoked" : "installed",
        statusError: false,
        checking: false,
        connected: connection.status === "connected",
        draft: false,
      })}
      remove={{
        description:
          "This removes the Google Drive connection and its saved access. The Workspace sources that use it stop syncing. Files already in GitHub stay in place. To end the access at Google too, remove ctxpipe in the settings of the Google account.",
        onConfirm: () => removeMutation.mutate(),
      }}
      workspace={connectorDash(connection.displayName)}
      actionLabel={isRevoked ? "Reconnect Google Drive" : "Manage"}
      onAction={onOpenSetup}
    >
      {isRevoked ? (
        <p className="type-body text-muted-foreground">
          Google does not accept the access of this connection any more.
          Reconnect the same Google account.
        </p>
      ) : null}
    </ConnectorListItem>
  )
}
