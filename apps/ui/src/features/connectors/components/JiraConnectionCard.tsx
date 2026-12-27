"use client"

import { IconBrandJira } from "@tabler/icons-react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

import { ConnectorUsedIn } from "@/features/workspace-sources/ConnectorUsedIn"
import { useConnectorSync } from "@/features/workspace-sources/useConnectorSync"

import { resolveConnectorHealth } from "../connectorHealth"
import { deleteJiraConnector } from "../queries/jira-connector"
import {
  type OrgConnectionListItem,
  orgConnectionsKeys,
} from "../queries/org-connections"
import { ConnectorListItem, connectorDash } from "./ConnectorListItem"

type JiraConnectionCardProps = {
  orgSlug: string
  /** The row of the connections list. It has all that the card shows. */
  connection: Pick<OrgConnectionListItem, "id" | "status" | "displayName">
  /** The catalog Fix marks the card for a moment. */
  marked?: boolean
  onOpenSetup: () => void
}

/**
 * The Jira row on the connectors page. It shows the connection health and the
 * next setup action, and lets an admin remove the connection. It tells the
 * admin when the Jira app must be installed again.
 */
export function JiraConnectionCard({
  orgSlug,
  connection,
  marked,
  onOpenSetup,
}: JiraConnectionCardProps) {
  const connectionId = connection.id
  const connected = connection.status === "connected"
  const draft = connection.status === "setup_pending"
  const queryClient = useQueryClient()
  const removeMutation = useMutation({
    mutationFn: () => deleteJiraConnector(orgSlug, connectionId),
    onSuccess: async () => {
      toast.success("Jira connector removed.")
      await queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const sync = useConnectorSync({ orgSlug, connectionId, provider: "jira" })
  const health = resolveConnectorHealth({
    statusError: false,
    checking: false,
    connected,
    draft,
  })

  return (
    <ConnectorListItem
      connectionId={connectionId}
      marked={marked}
      usedIn={
        <ConnectorUsedIn
          orgSlug={orgSlug}
          connectionId={connectionId}
          provider="jira"
        />
      }
      sync={sync}
      name="Jira"
      icon={<IconBrandJira className="size-5 text-foreground" aria-hidden />}
      health={health}
      remove={{
        description:
          "This removes the Jira connection from ctxpipe. The Workspace sources that use it stop syncing. Files already in GitHub stay in place. To remove the app from Jira too, uninstall it in the Jira admin settings.",
        onConfirm: () => removeMutation.mutate(),
      }}
      workspace={connectorDash(connection.displayName)}
      actionLabel={
        connected ? "Manage" : draft ? "Continue setup" : "Reconnect Jira"
      }
      onAction={onOpenSetup}
    >
      {!connected && !draft ? (
        <p className="type-body text-muted-foreground">
          Jira does not accept the ctxpipe app of this connection any more.
          Install the app again on the same site.
        </p>
      ) : null}
    </ConnectorListItem>
  )
}
