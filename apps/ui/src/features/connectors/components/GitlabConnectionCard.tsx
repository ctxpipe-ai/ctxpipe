"use client"

import { IconBrandGitlab } from "@tabler/icons-react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

import { ConnectorUsedIn } from "@/features/workspace-sources/ConnectorUsedIn"
import { useConnectorSync } from "@/features/workspace-sources/useConnectorSync"

import { resolveConnectorHealth } from "../connectorHealth"
import {
  deleteGitlabConnector,
  fetchGitlabConnectorStatus,
  gitlabConnectorKeys,
} from "../queries/gitlab-connector"
import { orgConnectionsKeys } from "../queries/org-connections"
import { ConnectorListItem, connectorDash } from "./ConnectorListItem"

type GitlabConnectionCardProps = {
  orgSlug: string
  connectionId: string
  /** The catalog Fix marks the card for a moment. */
  marked?: boolean
  onOpenSetup: () => void
}

/**
 * The GitLab row on the connectors page: the connection health, the last day
 * of the access token, and the next setup action. An admin can remove the
 * connection here.
 */
export function GitlabConnectionCard({
  orgSlug,
  connectionId,
  marked,
  onOpenSetup,
}: GitlabConnectionCardProps) {
  const queryClient = useQueryClient()
  const {
    data: status,
    isPending,
    isError,
    refetch,
  } = useQuery({
    queryKey: gitlabConnectorKeys.status(orgSlug, connectionId),
    queryFn: () => fetchGitlabConnectorStatus(orgSlug, connectionId),
  })
  const removeMutation = useMutation({
    mutationFn: () => deleteGitlabConnector(orgSlug, connectionId),
    onSuccess: async () => {
      toast.success("GitLab connector removed.")
      await queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const sync = useConnectorSync({ orgSlug, connectionId, provider: "gitlab" })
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
      ? "Reconnect GitLab"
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
          provider="gitlab"
        />
      }
      sync={sync}
      name="GitLab"
      icon={<IconBrandGitlab className="size-5 text-foreground" />}
      health={health}
      remove={{
        description:
          "This removes the GitLab connection and its saved tokens. Its merge requests and issues stop syncing. ctxpipe can then read a private repository only if another GitLab connection can read it. Files already in GitHub stay in place. Delete the webhook and the access token in GitLab too.",
        onConfirm: () => removeMutation.mutate(),
      }}
      workspace={connectorDash(status?.tokenName)}
      actionLabel={isError ? "Retry" : actionLabel}
      onAction={
        isError ? () => void refetch() : actionLabel ? onOpenSetup : undefined
      }
    >
      {status?.status === "revoked" ? (
        <p className="type-body text-muted-foreground">
          GitLab does not accept the saved token. Reconnect with a new token.
        </p>
      ) : null}
      {status?.status === "installed" && status.tokenExpiresAt ? (
        <p className="type-body text-muted-foreground">
          The access token expires on {status.tokenExpiresAt}.
        </p>
      ) : null}
      {status?.status === "installed" && !status.webhookConfigured ? (
        <p className="type-body text-muted-foreground">
          Until you add the webhook, ctxpipe looks for a push one time each
          hour, and merge requests and issues sync once a day.
        </p>
      ) : null}
    </ConnectorListItem>
  )
}
