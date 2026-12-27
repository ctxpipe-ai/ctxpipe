"use client"

import { IconBrandAzure } from "@tabler/icons-react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { ExternalLink } from "@/components/ui/ExternalLink"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { InlineLoader } from "@/components/ui/InlineLoader"
import { Modal } from "@/components/ui/Modal"
import { AddToWorkspacesStep } from "@/features/workspace-sources/AddToWorkspacesStep"
import type { OpenedPullRequest } from "@/features/workspace-sources/useAddToWorkspaces"
import { retryQuery } from "@/lib/api-result"

import {
  clearOAuthPopupResult,
  openOAuthPopup,
  useOAuthPopupResult,
} from "../hooks/useOAuthPopupResult"
import {
  fetchAzureDevOpsSetup,
  azureDevOpsConnectorKeys,
  startAzureDevOpsOAuth,
} from "../queries/azure-devops-connector"
import {
  orgConnectionsKeys,
  orgConnectionsOptions,
} from "../queries/org-connections"
import { ConnectorSetupFrame } from "./ConnectorSetupFrame"
import { ConnectorSetupStepper } from "./ConnectorSetupStepper"

const STEPS = [
  { id: "connect", label: "Connect Azure DevOps" },
  { id: "workspaces", label: "Add to Workspaces" },
] as const

type AzureDevOpsSetupDialogProps = {
  orgSlug: string
  connectionId?: string
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onConnectionIdChange: (connectionId: string) => void
}

/**
 * Connect a Microsoft account, then select projects and add them to Workspaces
 * (ADR-050, ADR-089). A revoked connection starts at the connect step.
 */
export function AzureDevOpsSetupDialog({
  orgSlug,
  connectionId,
  isOpen,
  onOpenChange,
  onConnectionIdChange,
}: AzureDevOpsSetupDialogProps) {
  const [pullRequests, setPullRequests] = useState<OpenedPullRequest[]>([])
  const workspacesDone = pullRequests.length > 0
  const connectionsQuery = useQuery({
    ...orgConnectionsOptions(orgSlug),
    enabled: isOpen && Boolean(connectionId),
    retry: retryQuery,
  })
  const connection = connectionsQuery.data?.find(
    (item) => item.id === connectionId,
  )
  const isConnected = connection?.status === "connected"

  const body = (() => {
    // A new connection comes into the list with the next read of it.
    if (connectionId && !connection && connectionsQuery.isFetching)
      return <InlineLoader label="Loading the Azure DevOps connector" />
    if (connectionId && connectionsQuery.isError)
      return (
        <InlineAlert
          variant="error"
          actions={
            <Button
              variant="secondary"
              onPress={() => void connectionsQuery.refetch()}
            >
              Retry
            </Button>
          }
        >
          Could not load the Azure DevOps connector.
        </InlineAlert>
      )
    if (!connectionId || !isConnected)
      return (
        <ConnectStep
          orgSlug={orgSlug}
          connectionId={connectionId}
          isOpen={isOpen}
          onConnected={onConnectionIdChange}
        />
      )
    // The merge step is the last item of the setup steps.
    if (workspacesDone) return null
    return (
      <AddToWorkspacesStep
        orgSlug={orgSlug}
        provider="azure-devops"
        connectionId={connectionId}
        label="Azure DevOps"
        description="the projects for each"
        items="the projects"
        onDone={setPullRequests}
      />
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
        icon={<IconBrandAzure className="size-5 text-foreground" />}
        title="Set up Azure DevOps connector"
        description="Connect a Microsoft account, then select the projects for each Workspace."
        onClose={() => onOpenChange(false)}
      >
        <ConnectorSetupStepper
          steps={STEPS}
          currentIndex={workspacesDone ? STEPS.length : isConnected ? 1 : 0}
          mergeStep={workspacesDone ? { orgSlug, pullRequests } : undefined}
        />
        {body}
      </ConnectorSetupFrame>
    </Modal>
  )
}

function ConnectStep(props: {
  orgSlug: string
  /** Set for a revoked connection. */
  connectionId?: string
  isOpen: boolean
  onConnected: (connectionId: string) => void
}) {
  const { orgSlug, connectionId } = props
  const queryClient = useQueryClient()
  const [refusal, setRefusal] = useState<string | null>(null)
  const setupQuery = useQuery({
    queryKey: azureDevOpsConnectorKeys.setup(orgSlug),
    queryFn: () => fetchAzureDevOpsSetup(orgSlug),
    enabled: props.isOpen,
    retry: retryQuery,
  })
  useOAuthPopupResult({
    provider: "azure-devops",
    orgSlug,
    isEnabled: props.isOpen,
    onConnected: (nextConnectionId) => {
      setRefusal(null)
      props.onConnected(nextConnectionId)
      void queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
    },
    onError: setRefusal,
  })
  const connect = useMutation({
    mutationFn: async () => {
      setRefusal(null)
      clearOAuthPopupResult("azure-devops")
      const { authorizationUrl } = await startAzureDevOpsOAuth(
        orgSlug,
        connectionId,
      )
      openOAuthPopup("azure-devops", authorizationUrl)
    },
  })
  const problem = connect.error?.message ?? refusal

  if (setupQuery.isPending)
    return <InlineLoader label="Loading the Azure DevOps setup" />
  if (setupQuery.data?.isConfigured === false)
    return (
      <InlineAlert
        variant="warning"
        title="Azure DevOps is not set up on this ctxpipe deployment"
      >
        The operator of the deployment must add the Azure DevOps settings first.
        See{" "}
        <ExternalLink href="https://docs.ctxpipe.ai/docs/self-hosting/azure-devops">
          how to set up Azure DevOps
        </ExternalLink>
        .
      </InlineAlert>
    )

  return (
    <div className="space-y-related">
      <p className="type-body text-muted-foreground">
        Microsoft opens in a new window. Sign in with a work or school account.
        ctxpipe can read each project that this account can open, and it changes
        nothing in Azure DevOps.
      </p>
      <p className="type-body text-muted-foreground">
        <strong className="font-medium text-foreground">
          Everyone in a Workspace can read the projects that you select for it
        </strong>
        , even people who cannot open them in Azure DevOps.
      </p>
      {connectionId ? (
        <InlineAlert variant="warning">
          Microsoft does not accept the access of this connection any more.
          Connect again with an account of the same company.
        </InlineAlert>
      ) : null}
      {problem ? <InlineAlert variant="error">{problem}</InlineAlert> : null}
      <Button
        variant="primary"
        isPending={connect.isPending}
        onPress={() => connect.mutate()}
      >
        Connect Microsoft account
      </Button>
    </div>
  )
}
