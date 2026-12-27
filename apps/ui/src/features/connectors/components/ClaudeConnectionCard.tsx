"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { ConnectorUsedIn } from "@/features/workspace-sources/ConnectorUsedIn"
import { useConnectorSync } from "@/features/workspace-sources/useConnectorSync"

import { deleteClaudeConnector } from "../queries/claude-connector"
import {
  type OrgConnectionListItem,
  orgConnectionsKeys,
} from "../queries/org-connections"
import { ClaudeMark } from "./ClaudeMark"
import { ConnectorListItem, connectorDash } from "./ConnectorListItem"

type ClaudeConnectionCardProps = {
  orgSlug: string
  /** The row of the connections list. It has all that the card shows. */
  connection: Pick<OrgConnectionListItem, "id" | "status">
  /** The catalog Fix marks the card for a moment. */
  marked?: boolean
  /** With `reconnect`, the setup of a working connection opens at the key. */
  onOpenSetup: (options?: { reconnect: true }) => void
}

/**
 * The Claude artifacts row on the connectors page. It shows the connection
 * health and the next setup action, and lets an admin remove the connection.
 * It tells the admin when Claude refuses the saved key.
 */
export function ClaudeConnectionCard({
  orgSlug,
  connection,
  marked,
  onOpenSetup,
}: ClaudeConnectionCardProps) {
  const queryClient = useQueryClient()
  const connectionId = connection.id
  const connected = connection.status === "connected"
  const removeMutation = useMutation({
    mutationFn: () => deleteClaudeConnector(orgSlug, connectionId),
    onSuccess: async () => {
      toast.success("Claude connector removed.")
      await queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const sync = useConnectorSync({ orgSlug, connectionId, provider: "claude" })

  return (
    <ConnectorListItem
      connectionId={connectionId}
      marked={marked}
      usedIn={
        <ConnectorUsedIn
          orgSlug={orgSlug}
          connectionId={connectionId}
          provider="claude"
        />
      }
      sync={sync}
      name="Claude artifacts"
      icon={<ClaudeMark className="size-5 text-foreground" />}
      health={connected ? "connected" : "reconnect"}
      remove={{
        description:
          "This removes the Claude connection and its saved key. The Workspace sources that use it stop syncing. Files already in GitHub stay in place. Delete the key in Claude too.",
        onConfirm: () => removeMutation.mutate(),
      }}
      // Claude gives the name of the organization only with one more scope.
      workspace={connectorDash(null)}
      actionLabel={connected ? "Manage" : "Reconnect Claude"}
      onAction={() => onOpenSetup()}
    >
      {connected ? (
        <Button
          variant="quiet"
          edge="start"
          onPress={() => onOpenSetup({ reconnect: true })}
        >
          Replace the key
        </Button>
      ) : (
        <p className="type-body text-muted-foreground">
          Claude does not accept the saved key. It is deleted or disabled.
          Reconnect with a new key.
        </p>
      )}
    </ConnectorListItem>
  )
}
