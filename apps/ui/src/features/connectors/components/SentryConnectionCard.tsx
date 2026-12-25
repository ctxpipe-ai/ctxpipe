"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { ConnectorUsedIn } from "@/features/workspace-sources/ConnectorUsedIn"
import { useConnectorSync } from "@/features/workspace-sources/useConnectorSync"

import { resolveConnectorHealth } from "../connectorHealth"
import { orgConnectionsKeys } from "../queries/org-connections"
import {
  deleteSentryConnector,
  fetchSentryConnectorStatus,
  sentryConnectorKeys,
} from "../queries/sentry-connector"
import type { SentrySetupStep } from "../sentry-setup-model"
import { ConnectorListItem, connectorDash } from "./ConnectorListItem"
import { SentryMark } from "./SentryMark"

type SentryConnectionCardProps = {
  orgSlug: string
  connectionId: string
  /** The catalog Fix marks the card for a moment. */
  marked?: boolean
  onOpenSetup: (openAt?: SentrySetupStep) => void
}

/**
 * The Sentry row on the connectors page. It shows the connection health and
 * the next setup action, and lets an admin remove the connection. For a
 * working connection, it opens the webhook step again and replaces the
 * credentials.
 */
export function SentryConnectionCard({
  orgSlug,
  connectionId,
  marked,
  onOpenSetup,
}: SentryConnectionCardProps) {
  const queryClient = useQueryClient()
  const {
    data: status,
    isPending,
    isError,
    refetch,
  } = useQuery({
    queryKey: sentryConnectorKeys.status(orgSlug, connectionId),
    queryFn: () => fetchSentryConnectorStatus(orgSlug, connectionId),
  })
  const removeMutation = useMutation({
    mutationFn: () => deleteSentryConnector(orgSlug, connectionId),
    onSuccess: async () => {
      toast.success("Sentry connector removed.")
      await queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const sync = useConnectorSync({
    orgSlug,
    connectionId,
    provider: "sentry",
  })
  // A connection holds auth only (ADR-050): a saved token is connected.
  const health = resolveConnectorHealth({
    installationStatus: status?.status,
    statusError: isError,
    checking: isPending,
    connected: status?.status === "installed",
    draft: false,
  })
  // As on the other cards, Manage opens the Workspaces step of the setup.
  const actionLabel =
    status && (status.status === "revoked" ? "Reconnect Sentry" : "Manage")

  return (
    <ConnectorListItem
      connectionId={connectionId}
      marked={marked}
      usedIn={
        <ConnectorUsedIn
          orgSlug={orgSlug}
          connectionId={connectionId}
          provider="sentry"
        />
      }
      sync={sync}
      name="Sentry"
      icon={<SentryMark className="size-5 text-foreground" />}
      health={health}
      remove={{
        description:
          "This removes the Sentry connection and its saved credentials. The Workspace sources that use it stop syncing. Files already in GitHub stay in place. Delete the internal integration in Sentry too.",
        onConfirm: () => removeMutation.mutate(),
      }}
      workspace={connectorDash(status?.organizationSlug)}
      actionLabel={isError ? "Retry" : actionLabel}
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
          Sentry does not accept the saved token. Reconnect with a new token.
        </p>
      ) : null}
      {status?.status === "installed" ? (
        <div className="flex flex-wrap gap-3">
          <Button
            variant="quiet"
            edge="start"
            onPress={() => onOpenSetup("webhook")}
          >
            Show the webhook steps
          </Button>
          <Button variant="quiet" onPress={() => onOpenSetup("connect")}>
            Replace the credentials
          </Button>
        </div>
      ) : null}
    </ConnectorListItem>
  )
}
