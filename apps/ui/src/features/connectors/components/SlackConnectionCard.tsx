"use client"

import { IconBrandSlack } from "@tabler/icons-react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { toast } from "sonner"

import { ConnectorUsedIn } from "@/features/workspace-sources/ConnectorUsedIn"

import { resolveConnectorHealth } from "../connectorHealth"
import { orgConnectionsKeys } from "../queries/org-connections"
import {
  deleteSlackConnector,
  fetchSlackConnectorStatus,
  slackConnectorKeys,
} from "../queries/slack-connector"
import { formatSlackBotMention } from "../slack-setup-model"
import { ConnectorListItem, connectorDash } from "./ConnectorListItem"
import { SlackSetupDialog } from "./SlackSetupDialog"

type SlackConnectionCardProps = {
  orgSlug: string
  connectionId: string
  /** The catalog Fix marks the card for a moment. */
  marked?: boolean
}

/**
 * The Slack row on the connectors page. It shows the connection health and
 * the next setup action, and lets an admin remove the connection. It tells
 * the admin how to invite the bot to a channel, and opens the Slack setup
 * dialog itself.
 */
export function SlackConnectionCard({
  orgSlug,
  connectionId,
  marked,
}: SlackConnectionCardProps) {
  const queryClient = useQueryClient()
  const [setupOpen, setSetupOpen] = useState(false)

  const {
    data: status,
    isPending,
    isError,
    refetch,
  } = useQuery({
    queryKey: slackConnectorKeys.status(orgSlug, connectionId),
    queryFn: () => fetchSlackConnectorStatus(orgSlug, connectionId),
  })

  const removeMutation = useMutation({
    mutationFn: () => deleteSlackConnector(orgSlug, connectionId),
    onSuccess: async () => {
      toast.success("Slack connector removed.")
      setSetupOpen(false)
      await queryClient.cancelQueries({
        queryKey: slackConnectorKeys.status(orgSlug, connectionId),
      })
      await queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
      queryClient.removeQueries({
        queryKey: slackConnectorKeys.status(orgSlug, connectionId),
      })
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Remove failed")
    },
  })

  // A connection holds auth only (ADR-050); Workspace sources map channels.
  // The mention capture repository is optional.
  const installed = Boolean(status?.isInstalled)
  const capturing = installed && status?.setupPhase === "live"
  const health = resolveConnectorHealth({
    installationStatus: status?.installationStatus,
    statusError: isError,
    checking: isPending || !status,
    connected: installed,
    draft: !installed,
  })

  return (
    <>
      <ConnectorListItem
        connectionId={connectionId}
        marked={marked}
        usedIn={
          <ConnectorUsedIn
            orgSlug={orgSlug}
            connectionId={connectionId}
            provider="slack"
          />
        }
        name="Slack"
        icon={<IconBrandSlack className="size-5 text-foreground" aria-hidden />}
        health={health}
        remove={{
          description:
            "This removes the Slack connection. @mention capture stops. The source files and the files already committed to Git stay.",
          onConfirm: () => removeMutation.mutate(),
        }}
        workspace={connectorDash(status?.teamName)}
        actionLabel={
          isError
            ? "Retry"
            : isPending || !status
              ? undefined
              : installed
                ? "Manage"
                : "Set up"
        }
        onAction={
          isError
            ? () => void refetch()
            : isPending || !status
              ? undefined
              : () => setSetupOpen(true)
        }
      >
        {capturing ? (
          <p className="type-body text-muted-foreground">
            Invite the bot with{" "}
            <code className="rounded-md bg-muted px-1 py-0.5 text-xs">
              /invite {formatSlackBotMention(status?.botHandle)}
            </code>
            , then mention{" "}
            <code className="rounded-md bg-muted px-1 py-0.5 text-xs">
              {formatSlackBotMention(status?.botHandle)}
            </code>{" "}
            in a thread to capture it, or say capture this.
          </p>
        ) : null}
      </ConnectorListItem>

      <SlackSetupDialog
        orgSlug={orgSlug}
        connectionId={connectionId}
        isOpen={setupOpen}
        onOpenChange={setSetupOpen}
      />
    </>
  )
}
