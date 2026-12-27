"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { ConnectorUsedIn } from "@/features/workspace-sources/ConnectorUsedIn"
import { useConnectorSync } from "@/features/workspace-sources/useConnectorSync"

import { resolveConnectorHealth } from "../connectorHealth"
import {
  granolaConnectorKeys,
  deleteGranolaConnector,
  fetchGranolaConnectorStatus,
} from "../queries/granola-connector"
import { orgConnectionsKeys } from "../queries/org-connections"
import { getWebhookCardCtaLabel } from "../webhook-setup-model"
import { ConnectorListItem, connectorDash } from "./ConnectorListItem"
import { GranolaMark } from "./GranolaMark"

type GranolaConnectionCardProps = {
  orgSlug: string
  connectionId: string
  /** The catalog Fix marks the card for a moment. */
  marked?: boolean
  onOpenSetup: (options?: { replaceWebhook: true }) => void
}

/**
 * The Granola row on the connectors page. It shows the connection health
 * and the next setup action, and lets an admin remove the connection. It
 * tells the admin when Granola refuses the saved key, when the last sync
 * could not read a part, or when no webhook is set.
 */
export function GranolaConnectionCard({
  orgSlug,
  connectionId,
  marked,
  onOpenSetup,
}: GranolaConnectionCardProps) {
  const queryClient = useQueryClient()
  const {
    data: status,
    isPending,
    isError,
    refetch,
  } = useQuery({
    queryKey: granolaConnectorKeys.status(orgSlug, connectionId),
    queryFn: () => fetchGranolaConnectorStatus(orgSlug, connectionId),
  })
  const removeMutation = useMutation({
    mutationFn: () => deleteGranolaConnector(orgSlug, connectionId),
    onSuccess: async () => {
      toast.success("Granola connector removed.")
      await queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const sync = useConnectorSync({
    orgSlug,
    connectionId,
    provider: "granola",
  })
  // A connection holds auth only (ADR-050): a saved key is connected.
  const health = resolveConnectorHealth({
    installationStatus: status?.status,
    statusError: isError,
    checking: isPending,
    connected: status?.status === "installed",
    draft: false,
  })
  const actionLabel = status ? getWebhookCardCtaLabel("Granola", status) : null

  return (
    <ConnectorListItem
      connectionId={connectionId}
      marked={marked}
      usedIn={
        <ConnectorUsedIn
          orgSlug={orgSlug}
          connectionId={connectionId}
          provider="granola"
        />
      }
      sync={sync}
      name="Granola"
      icon={<GranolaMark className="size-5 text-foreground" />}
      health={health}
      remove={{
        description:
          "This removes the Granola connection, its saved key and its signing secret. The Workspace sources that use it stop syncing. Files already in GitHub stay in place. Revoke the API key and delete the webhook in Granola too.",
        onConfirm: () => removeMutation.mutate(),
      }}
      workspace={connectorDash(status?.workspaceName)}
      actionLabel={isError ? "Retry" : (actionLabel ?? undefined)}
      onAction={
        isError
          ? () => void refetch()
          : actionLabel
            ? () => onOpenSetup()
            : undefined
      }
    >
      {status?.status === "revoked" ? (
        <p className="type-body text-muted-foreground">
          Granola does not accept the saved key. Reconnect with a new key.
        </p>
      ) : null}
      {status?.status === "installed" && status.problem ? (
        <InlineAlert variant="warning">{status.problem}</InlineAlert>
      ) : null}
      {status?.status === "installed" && !status.webhookConfigured ? (
        <p className="type-body text-muted-foreground">
          Notes sync once a day until you add the webhook.
        </p>
      ) : null}
      {status?.status === "installed" && status.webhookConfigured ? (
        <Button
          variant="quiet"
          edge="start"
          onPress={() => onOpenSetup({ replaceWebhook: true })}
        >
          Replace the signing secret
        </Button>
      ) : null}
    </ConnectorListItem>
  )
}
