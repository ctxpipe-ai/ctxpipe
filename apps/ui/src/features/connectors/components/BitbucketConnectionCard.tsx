"use client"

import { IconBrandBitbucket } from "@tabler/icons-react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

import { ConnectorUsedIn } from "@/features/workspace-sources/ConnectorUsedIn"
import { useConnectorSync } from "@/features/workspace-sources/useConnectorSync"

import { resolveConnectorHealth } from "../connectorHealth"
import {
  deleteBitbucketConnector,
  fetchBitbucketConnectorStatus,
  bitbucketConnectorKeys,
} from "../queries/bitbucket-connector"
import { orgConnectionsKeys } from "../queries/org-connections"
import { ConnectorListItem, connectorDash } from "./ConnectorListItem"

type BitbucketConnectionCardProps = {
  orgSlug: string
  connectionId: string
  /** The catalog Fix marks the card for a moment. */
  marked?: boolean
  onOpenSetup: () => void
}

/**
 * The Bitbucket row on the connectors page: the connection health and
 * the next setup action. An admin can remove the
 * connection here.
 */
export function BitbucketConnectionCard({
  orgSlug,
  connectionId,
  marked,
  onOpenSetup,
}: BitbucketConnectionCardProps) {
  const queryClient = useQueryClient()
  const {
    data: status,
    isPending,
    isError,
    refetch,
  } = useQuery({
    queryKey: bitbucketConnectorKeys.status(orgSlug, connectionId),
    queryFn: () => fetchBitbucketConnectorStatus(orgSlug, connectionId),
  })
  const removeMutation = useMutation({
    mutationFn: () => deleteBitbucketConnector(orgSlug, connectionId),
    onSuccess: async () => {
      toast.success("Bitbucket connector removed.")
      await queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const sync = useConnectorSync({
    orgSlug,
    connectionId,
    provider: "bitbucket",
  })
  const health = resolveConnectorHealth({
    installationStatus: status?.status,
    statusError: isError,
    checking: isPending,
    connected: status?.status === "installed",
    draft: false,
  })
  const actionLabel = !status
    ? undefined
    : status.status === "revoked"
      ? "Reconnect Bitbucket"
      : status.webhookConfigured
        ? "Manage"
        : "Add the webhook"

  return (
    <ConnectorListItem
      connectionId={connectionId}
      marked={marked}
      usedIn={
        <ConnectorUsedIn
          orgSlug={orgSlug}
          connectionId={connectionId}
          provider="bitbucket"
        />
      }
      sync={sync}
      name="Bitbucket"
      icon={<IconBrandBitbucket className="size-5 text-foreground" />}
      health={health}
      remove={{
        description:
          "This removes the Bitbucket connection and its saved tokens. ctxpipe can then read only the public repositories on Bitbucket, and the pull requests stop syncing. Files already in GitHub stay in place. Delete the webhook and the access token in Bitbucket too.",
        onConfirm: () => removeMutation.mutate(),
      }}
      workspace={connectorDash(status?.repository.split("/")[0])}
      actionLabel={isError ? "Retry" : actionLabel}
      onAction={
        isError ? () => void refetch() : actionLabel ? onOpenSetup : undefined
      }
    >
      {status?.status === "revoked" ? (
        <p className="type-body text-muted-foreground">
          Bitbucket does not accept the saved token. Reconnect with a new token.
        </p>
      ) : null}
      {status?.status === "installed" && !status.webhookConfigured ? (
        <p className="type-body text-muted-foreground">
          Until you add the webhook, ctxpipe looks for a push one time each
          hour, and pull requests sync once a day.
        </p>
      ) : null}
    </ConnectorListItem>
  )
}
