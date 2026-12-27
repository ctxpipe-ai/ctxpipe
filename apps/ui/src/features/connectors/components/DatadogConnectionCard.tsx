"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { ConnectorUsedIn } from "@/features/workspace-sources/ConnectorUsedIn"
import { useConnectorSync } from "@/features/workspace-sources/useConnectorSync"

import { resolveConnectorHealth } from "../connectorHealth"
import {
  datadogConnectorKeys,
  deleteDatadogConnector,
  fetchDatadogConnectorStatus,
} from "../queries/datadog-connector"
import { orgConnectionsKeys } from "../queries/org-connections"
import { ConnectorListItem, connectorDash } from "./ConnectorListItem"
import { DatadogMark } from "./DatadogMark"

type DatadogConnectionCardProps = {
  orgSlug: string
  connectionId: string
  /** The catalog Fix marks the card for a moment. */
  marked?: boolean
  /** With `replaceToken`, the setup of a working connection opens at the token. */
  onOpenSetup: (options?: { replaceToken: true }) => void
}

/**
 * The Datadog row on the connectors page. It shows the connection health and
 * the next setup action, and lets an admin remove the connection. It tells
 * the admin when Datadog refuses the saved token, and opens the setup to
 * replace a token before it expires.
 */
export function DatadogConnectionCard({
  orgSlug,
  connectionId,
  marked,
  onOpenSetup,
}: DatadogConnectionCardProps) {
  const queryClient = useQueryClient()
  const {
    data: status,
    isPending,
    isError,
    refetch,
  } = useQuery({
    queryKey: datadogConnectorKeys.status(orgSlug, connectionId),
    queryFn: () => fetchDatadogConnectorStatus(orgSlug, connectionId),
  })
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
  // A connection holds auth only (ADR-050): a saved token is connected.
  const health = resolveConnectorHealth({
    installationStatus: status?.status,
    statusError: isError,
    checking: isPending,
    connected: status?.status === "installed",
    draft: false,
  })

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
      health={health}
      remove={{
        description:
          "This removes the Datadog connection and its saved token. The Workspace sources that use it stop syncing. Files already in GitHub stay in place. Revoke the token in Datadog too.",
        onConfirm: () => removeMutation.mutate(),
      }}
      workspace={connectorDash(status?.organizationName)}
      actionLabel={
        isError
          ? "Retry"
          : status
            ? status.status === "revoked"
              ? "Reconnect Datadog"
              : "Manage"
            : undefined
      }
      onAction={
        isError
          ? () => void refetch()
          : status
            ? () => onOpenSetup()
            : undefined
      }
    >
      {status?.status === "revoked" ? (
        <p className="type-body text-muted-foreground">
          Datadog does not accept the saved token. It is revoked or expired.
          Reconnect with a new token.
        </p>
      ) : null}
      {status?.status === "installed" ? (
        <Button
          variant="quiet"
          edge="start"
          onPress={() => onOpenSetup({ replaceToken: true })}
        >
          Replace the access token
        </Button>
      ) : null}
    </ConnectorListItem>
  )
}
