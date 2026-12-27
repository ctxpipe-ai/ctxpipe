"use client"

import { IconBrandJira } from "@tabler/icons-react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

import { ConnectorUsedIn } from "@/features/workspace-sources/ConnectorUsedIn"
import { useConnectorSync } from "@/features/workspace-sources/useConnectorSync"

import { resolveConnectorHealth } from "../connectorHealth"
import {
  deleteJiraConnector,
  fetchJiraConnectorStatus,
  jiraConnectorKeys,
} from "../queries/jira-connector"
import { orgConnectionsKeys } from "../queries/org-connections"
import { ConnectorListItem, connectorDash } from "./ConnectorListItem"

type JiraConnectionCardProps = {
  orgSlug: string
  connectionId: string
  /** The catalog Fix marks the card for a moment. */
  marked?: boolean
  onOpenSetup: () => void
}

const ACTIONS = {
  pending: "Continue setup",
  installed: "Manage",
  revoked: "Reconnect Jira",
} as const

/**
 * The Jira row on the connectors page. It shows the connection health and the
 * next setup action, and lets an admin remove the connection. It tells the
 * admin when the Jira app must be installed again.
 */
export function JiraConnectionCard({
  orgSlug,
  connectionId,
  marked,
  onOpenSetup,
}: JiraConnectionCardProps) {
  const queryClient = useQueryClient()
  const {
    data: status,
    isPending,
    isError,
    refetch,
  } = useQuery({
    queryKey: jiraConnectorKeys.status(orgSlug, connectionId),
    queryFn: () => fetchJiraConnectorStatus(orgSlug, connectionId),
  })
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
    installationStatus: status?.status,
    statusError: isError,
    checking: isPending,
    connected: status?.status === "installed",
    draft: status?.status === "pending",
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
      workspace={connectorDash(status?.siteHost)}
      actionLabel={isError ? "Retry" : status && ACTIONS[status.status]}
      onAction={
        isError ? () => void refetch() : status ? onOpenSetup : undefined
      }
    >
      {status?.status === "revoked" ? (
        <p className="type-body text-muted-foreground">
          Jira does not accept the ctxpipe app of this connection any more.
          Install the app again on the same site.
        </p>
      ) : null}
    </ConnectorListItem>
  )
}
