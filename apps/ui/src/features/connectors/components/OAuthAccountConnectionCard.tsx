"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import type { ComponentType } from "react"
import { toast } from "sonner"

import { ConnectorUsedIn } from "@/features/workspace-sources/ConnectorUsedIn"
import { useConnectorSync } from "@/features/workspace-sources/useConnectorSync"

import { resolveConnectorHealth } from "../connectorHealth"
import {
  type OrgConnectionListItem,
  orgConnectionsKeys,
} from "../queries/org-connections"
import { ConnectorListItem, connectorDash } from "./ConnectorListItem"

export type OAuthAccountConnectionCardProps = {
  orgSlug: string
  connection: OrgConnectionListItem
  /** The catalog Fix marks the card for a moment. */
  marked?: boolean
  onOpenSetup: () => void
}

/**
 * The row of a connector that signs in with an account of the provider
 * (OAuth) on the connectors page. It shows the connection health and the next
 * setup action, and lets an admin remove the connection. It tells the admin
 * when the provider ended the access. Its action opens the setup dialog
 * (`OAuthAccountSetupDialog`).
 */
export function OAuthAccountConnectionCard({
  provider,
  label,
  Icon,
  endAccess,
  reconnect,
  remove,
  orgSlug,
  connection,
  marked,
  onOpenSetup,
}: OAuthAccountConnectionCardProps & {
  provider: "google-drive" | "azure-devops" | "sharepoint"
  /** The product name, for example Google Drive. */
  label: string
  Icon: ComponentType<{ className?: string }>
  /** How a person ends the access at the provider. */
  endAccess: string
  /** What to do when the provider does not accept the access any more. */
  reconnect: string
  remove: (orgSlug: string, connectionId: string) => Promise<void>
}) {
  const queryClient = useQueryClient()
  const connectionId = connection.id
  const removeMutation = useMutation({
    mutationFn: () => remove(orgSlug, connectionId),
    onSuccess: async () => {
      toast.success(`${label} connector removed.`)
      await queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const sync = useConnectorSync({
    orgSlug,
    connectionId,
    provider,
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
          provider={provider}
        />
      }
      sync={sync}
      name={label}
      icon={<Icon className="size-5 text-foreground" />}
      health={resolveConnectorHealth({
        installationStatus: isRevoked ? "revoked" : "installed",
        statusError: false,
        checking: false,
        connected: connection.status === "connected",
        draft: false,
      })}
      remove={{
        description: `This removes the ${label} connection and its saved access. The Workspace sources that use it stop syncing. Files already in GitHub stay in place. ${endAccess}`,
        onConfirm: () => removeMutation.mutate(),
      }}
      workspace={connectorDash(connection.displayName)}
      actionLabel={isRevoked ? `Reconnect ${label}` : "Manage"}
      onAction={onOpenSetup}
    >
      {isRevoked ? (
        <p className="type-body text-muted-foreground">{reconnect}</p>
      ) : null}
    </ConnectorListItem>
  )
}
