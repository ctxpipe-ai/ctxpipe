"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { ConnectorUsedIn } from "@/features/workspace-sources/ConnectorUsedIn"
import { useConnectorSync } from "@/features/workspace-sources/useConnectorSync"

import { deleteDatadogConnector } from "../queries/datadog-connector"
import {
  type OrgConnectionListItem,
  orgConnectionsKeys,
} from "../queries/org-connections"
import { ConnectorListItem, connectorDash } from "./ConnectorListItem"
import { DatadogMark } from "./DatadogMark"

type DatadogConnectionCardProps = {
  orgSlug: string
  /** The row of the connections list. It has all that the card shows. */
  connection: Pick<OrgConnectionListItem, "id" | "displayName" | "status">
  /** The catalog Fix marks the card for a moment. */
  marked?: boolean
  /** With `reconnect`, the setup of a working connection opens at the token. */
  onOpenSetup: (options?: { reconnect: true }) => void
}

/**
 * The Datadog row on the connectors page. It shows the connection health and
 * the next setup action, and lets an admin remove the connection. It tells
 * the admin when Datadog refuses the saved token, and opens the setup to
 * replace a token before it expires.
 */
export function DatadogConnectionCard({
  orgSlug,
  connection,
  marked,
  onOpenSetup,
}: DatadogConnectionCardProps) {
  const queryClient = useQueryClient()
  const connectionId = connection.id
  const connected = connection.status === "connected"
  const removeMutation = useMutation({
    mutationFn: () => deleteDatadogConnector(orgSlug, connectionId),
    onSuccess: async () => {
      toast.success("Datadog connector removed.")
      await queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const sync = useConnectorSync({ orgSlug, connectionId, provider: "datadog" })

  return (
    <ConnectorListItem
      connectionId={connectionId}
      marked={marked}
      usedIn={
        <ConnectorUsedIn
          orgSlug={orgSlug}
          connectionId={connectionId}
          provider="datadog"
        />
      }
      sync={sync}
      name="Datadog"
      icon={<DatadogMark className="size-5 text-foreground" />}
      health={connected ? "connected" : "reconnect"}
      remove={{
        description:
          "This removes the Datadog connection and its saved token. The Workspace sources that use it stop syncing. Files already in GitHub stay in place. Revoke the token in Datadog too.",
        onConfirm: () => removeMutation.mutate(),
      }}
      workspace={connectorDash(connection.displayName)}
      actionLabel={connected ? "Manage" : "Reconnect Datadog"}
      onAction={() => onOpenSetup()}
    >
      {connected ? (
        <Button
          variant="quiet"
          edge="start"
          onPress={() => onOpenSetup({ reconnect: true })}
        >
          Replace the access token
        </Button>
      ) : (
        <p className="type-body text-muted-foreground">
          Datadog does not accept the saved token. It is revoked or expired.
          Reconnect with a new token.
        </p>
      )}
    </ConnectorListItem>
  )
}
