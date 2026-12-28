"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { ConnectorUsedIn } from "@/features/workspace-sources/ConnectorUsedIn"
import { useConnectorSync } from "@/features/workspace-sources/useConnectorSync"

import {
  type OrgConnectionListItem,
  orgConnectionsKeys,
} from "../queries/org-connections"
import { deleteSnykConnector } from "../queries/snyk-connector"
import { ConnectorListItem, connectorDash } from "./ConnectorListItem"
import { SnykMark } from "./SnykMark"

type SnykConnectionCardProps = {
  orgSlug: string
  /** The row of the connections list. It has all that the card shows. */
  connection: Pick<OrgConnectionListItem, "id" | "displayName" | "status">
  /** The catalog Fix marks the card for a moment. */
  marked?: boolean
  /** With `reconnect`, the setup of a working connection opens at the token. */
  onOpenSetup: (options?: { reconnect: true }) => void
}

/**
 * The Snyk row on the connectors page. It shows the connection health and
 * the next setup action, and lets an admin remove the connection. It tells
 * the admin when Snyk refuses the saved token, and opens the setup to
 * replace a token before it ends.
 */
export function SnykConnectionCard({
  orgSlug,
  connection,
  marked,
  onOpenSetup,
}: SnykConnectionCardProps) {
  const queryClient = useQueryClient()
  const connectionId = connection.id
  const connected = connection.status === "connected"
  const removeMutation = useMutation({
    mutationFn: () => deleteSnykConnector(orgSlug, connectionId),
    onSuccess: async () => {
      toast.success("Snyk connector removed.")
      await queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const sync = useConnectorSync({ orgSlug, connectionId, provider: "snyk" })

  return (
    <ConnectorListItem
      connectionId={connectionId}
      marked={marked}
      usedIn={
        <ConnectorUsedIn
          orgSlug={orgSlug}
          connectionId={connectionId}
          provider="snyk"
        />
      }
      sync={sync}
      name="Snyk"
      icon={<SnykMark className="size-5 text-foreground" />}
      health={connected ? "connected" : "reconnect"}
      remove={{
        description:
          "This removes the Snyk connection and its saved token. The Workspace sources that use it stop syncing. Files already in GitHub stay in place. Delete the service account in Snyk too.",
        onConfirm: () => removeMutation.mutate(),
      }}
      workspace={connectorDash(connection.displayName)}
      actionLabel={connected ? "Manage" : "Reconnect Snyk"}
      onAction={() => onOpenSetup()}
    >
      {connected ? (
        <Button
          variant="quiet"
          edge="start"
          onPress={() => onOpenSetup({ reconnect: true })}
        >
          Replace the token
        </Button>
      ) : (
        <p className="type-body text-muted-foreground">
          Snyk does not accept the saved token. It is revoked, or it ended.
          Reconnect with a new token.
        </p>
      )}
    </ConnectorListItem>
  )
}
