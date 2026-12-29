"use client"

import { useQuery, useQueryClient } from "@tanstack/react-query"
import { type ReactNode, useState } from "react"

import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { InlineLoader } from "@/components/ui/InlineLoader"
import { Modal } from "@/components/ui/Modal"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { AddToWorkspacesStep } from "@/features/workspace-sources/AddToWorkspacesStep"
import type { OpenedPullRequest } from "@/features/workspace-sources/useAddToWorkspaces"
import { retryQuery } from "@/lib/api-result"

import { orgConnectionsKeys } from "../queries/org-connections"
import { ConnectorSetupFrame } from "./ConnectorSetupFrame"
import { ConnectorSetupStepper } from "./ConnectorSetupStepper"
import { SetupInstructions } from "./SetupInstructions"

type GitHostStatus = {
  status: "installed" | "revoked"
  webhookUrl: string
  webhookConfigured: boolean
}

export type GitHostSetupDialogProps = {
  orgSlug: string
  connectionId?: string
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onConnectionIdChange: (connectionId: string) => void
}

/**
 * The setup of a git host that ctxpipe reads with a pasted access token: the
 * token, the webhook, the repositories, then the mirror of the items (ADR-085,
 * ADR-095). Each host gives its own token and webhook steps.
 */
export function GitHostSetupDialog<S extends GitHostStatus>({
  orgSlug,
  connectionId,
  isOpen,
  onOpenChange,
  onConnectionIdChange,
  host,
  renderConnect,
  renderWebhook,
}: GitHostSetupDialogProps & {
  host: {
    provider: "gitlab" | "bitbucket"
    name: string
    icon: ReactNode
    /** The items of the mirror, for example "merge requests and issues". */
    items: string
    description: string
    /** The step that pastes the URL of a repository. */
    pasteUrl: string
    /** What a source selects, for example "the projects and groups". */
    scope: string
    statusKey: (orgSlug: string, connectionId: string) => readonly unknown[]
    fetchStatus: (orgSlug: string, connectionId: string) => Promise<S>
  }
  renderConnect: (step: {
    /** Undefined for a new connection. */
    status: S | undefined
    onConnected: (connectionId: string) => Promise<void>
  }) => ReactNode
  renderWebhook: (step: {
    connectionId: string
    status: S
    onSaved: () => void
    /** Go on without a new webhook. */
    onSkip: () => void
    onReplaceToken: () => void
  }) => ReactNode
}) {
  const queryClient = useQueryClient()
  // The step that the user opens again on a connection that works.
  const [reopened, setReopened] = useState<
    "connect" | "webhook" | "repositories" | "workspaces"
  >()
  const [pullRequests, setPullRequests] = useState<OpenedPullRequest[]>([])
  const done = pullRequests.length > 0
  const statusQuery = useQuery({
    queryKey: host.statusKey(orgSlug, connectionId ?? ""),
    queryFn: () => host.fetchStatus(orgSlug, connectionId ?? ""),
    enabled: isOpen && Boolean(connectionId),
    retry: retryQuery,
  })
  const status = statusQuery.data
  const step =
    status?.status !== "installed"
      ? "connect"
      : (reopened ?? (status.webhookConfigured ? "repositories" : "webhook"))
  const steps = [
    { id: "connect", label: `Connect ${host.name}` },
    { id: "webhook", label: "Add the webhook" },
    { id: "repositories", label: "Add repositories" },
    { id: "workspaces", label: `Add ${host.items}` },
  ]

  const body = (() => {
    if (connectionId && statusQuery.isPending) {
      return <InlineLoader label={`Loading the ${host.name} connector`} />
    }
    if (connectionId && (statusQuery.isError || !status)) {
      return (
        <InlineAlert
          variant="error"
          actions={
            <Button
              variant="secondary"
              onPress={() => void statusQuery.refetch()}
            >
              Retry
            </Button>
          }
        >
          Could not load the {host.name} connector.
        </InlineAlert>
      )
    }
    if (step === "connect" || !connectionId || !status) {
      return renderConnect({
        status,
        onConnected: async (nextConnectionId) => {
          setReopened(undefined)
          onConnectionIdChange(nextConnectionId)
          await Promise.all([
            queryClient.invalidateQueries({
              queryKey: host.statusKey(orgSlug, nextConnectionId),
            }),
            queryClient.invalidateQueries({
              queryKey: orgConnectionsKeys.list(orgSlug),
            }),
          ])
        },
      })
    }
    if (step === "webhook") {
      return renderWebhook({
        connectionId,
        status,
        onSaved: () => setReopened(undefined),
        onSkip: () => setReopened("repositories"),
        onReplaceToken: () => setReopened("connect"),
      })
    }
    // The merge step is the last item of the setup steps.
    if (done) return null
    if (step === "workspaces") {
      return (
        <AddToWorkspacesStep
          orgSlug={orgSlug}
          provider={host.provider}
          connectionId={connectionId}
          label={host.name}
          description={`${host.scope} for each`}
          items={host.scope}
          onDone={setPullRequests}
        />
      )
    }
    return (
      <div className="space-y-related">
        <TitleBlock
          size="step"
          title="Add repositories"
          description={
            status.webhookConfigured
              ? "ctxpipe can now read the private repositories that the token can read. A push to the default branch starts the indexing."
              : "ctxpipe can now read the private repositories that the token can read. Without the webhook, it looks for a push one time each hour."
          }
        />
        <SetupInstructions>
          <li>In a Workspace, open the Settings tab.</li>
          <li>Under Sources, select Add repositories, then Paste URL.</li>
          <li>{host.pasteUrl}</li>
        </SetupInstructions>
        <div className="flex flex-wrap gap-3">
          <Button
            variant="primary"
            className="rounded-md"
            onPress={() => setReopened("workspaces")}
          >
            Add {host.items}
          </Button>
          <Button
            variant="secondary"
            className="rounded-md"
            onPress={() => setReopened("webhook")}
          >
            Add another webhook
          </Button>
          <Button
            variant="secondary"
            className="rounded-md"
            onPress={() => setReopened("connect")}
          >
            Replace token
          </Button>
        </div>
      </div>
    )
  })()

  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isDismissable
      className="flex max-w-[min(92vw,720px)] flex-col"
    >
      <ConnectorSetupFrame
        icon={host.icon}
        title={`Set up ${host.name} connector`}
        description={host.description}
        onClose={() => onOpenChange(false)}
      >
        <ConnectorSetupStepper
          steps={steps}
          currentIndex={
            done
              ? steps.length
              : steps.findIndex((candidate) => candidate.id === step)
          }
          mergeStep={done ? { orgSlug, pullRequests } : undefined}
        />
        {body}
      </ConnectorSetupFrame>
    </Modal>
  )
}
