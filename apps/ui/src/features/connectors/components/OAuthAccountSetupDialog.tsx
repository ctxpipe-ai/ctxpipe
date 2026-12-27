"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { type ComponentType, type ReactNode, useState } from "react"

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
  orgConnectionsKeys,
  orgConnectionsOptions,
} from "../queries/org-connections"
import { ConnectorSetupFrame } from "./ConnectorSetupFrame"
import { ConnectorSetupStepper } from "./ConnectorSetupStepper"

/** What one connector gives to the shared setup. */
export type OAuthAccountConnector = {
  provider: "google-drive" | "azure-devops" | "sharepoint"
  /** The product name, for example Google Drive. */
  label: string
  Icon: ComponentType<{ className?: string }>
  /** The line below the title of the dialog. */
  description: string
  /** What a person selects, for example "the files". */
  items: string
  /** Who can read the content, and what ctxpipe can open. */
  consent: ReactNode
  /** What to do when the provider does not accept the access any more. */
  reconnect: string
  /** The page for the operator of a deployment. */
  docsUrl: string
  /** For example "Connect Google account". */
  connectLabel: string
  fetchSetup: (orgSlug: string) => Promise<{ isConfigured: boolean }>
  /** With `connectionId`, the flow reconnects that connection. */
  startOAuth: (
    orgSlug: string,
    connectionId?: string,
  ) => Promise<{ authorizationUrl: string }>
}

export type OAuthAccountSetupDialogProps = {
  orgSlug: string
  connectionId?: string
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onConnectionIdChange: (connectionId: string) => void
}

/**
 * The setup dialog of a connector that signs in with an account of the
 * provider (OAuth): connect the account, then select content and add it to
 * Workspaces (ADR-050). A revoked connection starts at the connect step. Use
 * it for a new connector of this kind, and give only its texts and requests.
 */
export function OAuthAccountSetupDialog({
  connector,
  orgSlug,
  connectionId,
  isOpen,
  onOpenChange,
  onConnectionIdChange,
}: OAuthAccountSetupDialogProps & { connector: OAuthAccountConnector }) {
  const { provider, label, Icon } = connector
  const steps = [
    { id: "connect", label: `Connect ${label}` },
    { id: "workspaces", label: "Add to Workspaces" },
  ]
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
      return <InlineLoader label={`Loading the ${label} connector`} />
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
          Could not load the {label} connector.
        </InlineAlert>
      )
    if (!connectionId || !isConnected)
      return (
        <ConnectStep
          connector={connector}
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
        provider={provider}
        connectionId={connectionId}
        label={label}
        description={`${connector.items} for each`}
        items={connector.items}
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
        icon={<Icon className="size-5 text-foreground" />}
        title={`Set up ${label} connector`}
        description={connector.description}
        onClose={() => onOpenChange(false)}
      >
        <ConnectorSetupStepper
          steps={steps}
          currentIndex={workspacesDone ? steps.length : isConnected ? 1 : 0}
          mergeStep={workspacesDone ? { orgSlug, pullRequests } : undefined}
        />
        {body}
      </ConnectorSetupFrame>
    </Modal>
  )
}

function ConnectStep(props: {
  connector: OAuthAccountConnector
  orgSlug: string
  /** Set for a revoked connection. */
  connectionId?: string
  isOpen: boolean
  onConnected: (connectionId: string) => void
}) {
  const { orgSlug, connectionId, connector } = props
  const { provider, label } = connector
  const queryClient = useQueryClient()
  const [refusal, setRefusal] = useState<string | null>(null)
  const setupQuery = useQuery({
    queryKey: ["oauth-account-setup", provider, orgSlug],
    queryFn: () => connector.fetchSetup(orgSlug),
    enabled: props.isOpen,
    retry: retryQuery,
  })
  useOAuthPopupResult({
    provider,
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
      clearOAuthPopupResult(provider)
      const { authorizationUrl } = await connector.startOAuth(
        orgSlug,
        connectionId,
      )
      openOAuthPopup(provider, authorizationUrl)
    },
  })
  const problem = connect.error?.message ?? refusal

  if (setupQuery.isPending)
    return <InlineLoader label={`Loading the ${label} setup`} />
  if (setupQuery.data?.isConfigured === false)
    return (
      <InlineAlert
        variant="warning"
        title={`${label} is not set up on this ctxpipe deployment`}
      >
        The operator of the deployment must add the {label} settings first. See{" "}
        <ExternalLink href={connector.docsUrl}>
          how to set up {label}
        </ExternalLink>
        .
      </InlineAlert>
    )

  return (
    <div className="space-y-related">
      {connector.consent}
      {connectionId ? (
        <InlineAlert variant="warning">{connector.reconnect}</InlineAlert>
      ) : null}
      {problem ? <InlineAlert variant="error">{problem}</InlineAlert> : null}
      <Button
        variant="primary"
        isPending={connect.isPending}
        onPress={() => connect.mutate()}
      >
        {connector.connectLabel}
      </Button>
    </div>
  )
}
