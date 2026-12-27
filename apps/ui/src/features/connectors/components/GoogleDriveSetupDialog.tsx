"use client"

import { IconBrandGoogleDrive } from "@tabler/icons-react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { ExternalLink } from "@/components/ui/ExternalLink"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { InlineLoader } from "@/components/ui/InlineLoader"
import { Modal } from "@/components/ui/Modal"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { AddToWorkspacesStep } from "@/features/workspace-sources/AddToWorkspacesStep"
import type { OpenedPullRequest } from "@/features/workspace-sources/useAddToWorkspaces"
import { retryQuery } from "@/lib/api-result"

import {
  clearOAuthPopupResult,
  useOAuthPopupResult,
} from "../hooks/useOAuthPopupResult"
import {
  fetchGoogleDriveSetup,
  fetchGoogleDriveStatus,
  googleDriveConnectorKeys,
  startGoogleDriveOAuth,
} from "../queries/google-drive-connector"
import { orgConnectionsKeys } from "../queries/org-connections"
import { ConnectorSetupFrame } from "./ConnectorSetupFrame"
import { ConnectorSetupStepper } from "./ConnectorSetupStepper"

const STEPS = [
  { id: "connect", label: "Connect Google Drive" },
  { id: "workspaces", label: "Add to Workspaces" },
] as const

type GoogleDriveSetupDialogProps = {
  orgSlug: string
  connectionId?: string
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onConnectionIdChange: (connectionId: string) => void
}

/**
 * Connect a Google account, then pick files and add them to Workspaces
 * (ADR-050, ADR-086). A revoked connection starts at the connect step.
 */
export function GoogleDriveSetupDialog({
  orgSlug,
  connectionId,
  isOpen,
  onOpenChange,
  onConnectionIdChange,
}: GoogleDriveSetupDialogProps) {
  const [pullRequests, setPullRequests] = useState<OpenedPullRequest[]>([])
  const workspacesDone = pullRequests.length > 0
  const statusQuery = useQuery({
    queryKey: googleDriveConnectorKeys.status(orgSlug, connectionId ?? ""),
    queryFn: () => fetchGoogleDriveStatus(orgSlug, connectionId ?? ""),
    enabled: isOpen && Boolean(connectionId),
    retry: retryQuery,
  })
  const isConnected = statusQuery.data?.status === "installed"

  const body = (() => {
    if (connectionId && statusQuery.isPending)
      return <InlineLoader label="Loading the Google Drive connector" />
    if (connectionId && statusQuery.isError)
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
          Could not load the Google Drive connector.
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
        provider="google-drive"
        connectionId={connectionId}
        label="Google Drive"
        description="the files for each"
        items="the files"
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
        icon={<IconBrandGoogleDrive className="size-5 text-foreground" />}
        title="Set up Google Drive connector"
        description="Connect a Google account, then pick the files for each Workspace."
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
    queryKey: googleDriveConnectorKeys.setup(orgSlug),
    queryFn: () => fetchGoogleDriveSetup(orgSlug),
    enabled: props.isOpen,
    retry: retryQuery,
  })
  useOAuthPopupResult({
    provider: "google-drive",
    orgSlug,
    isEnabled: props.isOpen,
    onConnected: (nextConnectionId) => {
      setRefusal(null)
      props.onConnected(nextConnectionId)
      void queryClient.invalidateQueries({
        queryKey: googleDriveConnectorKeys.status(orgSlug, nextConnectionId),
      })
      void queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
    },
    onError: setRefusal,
  })
  const connect = useMutation({
    mutationFn: async () => {
      setRefusal(null)
      clearOAuthPopupResult("google-drive")
      const { authorizationUrl } = await startGoogleDriveOAuth(
        orgSlug,
        connectionId,
      )
      if (
        !window.open(
          authorizationUrl,
          "ctxpipe-google-drive-oauth",
          "popup,width=640,height=760",
        )
      )
        throw new Error("Allow pop-ups for this site, then try again.")
    },
  })
  const problem = connect.error?.message ?? refusal

  if (setupQuery.isPending)
    return <InlineLoader label="Loading the Google Drive setup" />
  if (setupQuery.data?.isConfigured === false)
    return (
      <InlineAlert
        variant="warning"
        title="Google Drive is not set up on this ctxpipe deployment"
      >
        The operator of the deployment must add the Google Drive settings first.
        See{" "}
        <ExternalLink href="https://docs.ctxpipe.ai/docs/self-hosting/google-drive">
          how to set up Google Drive
        </ExternalLink>
        .
      </InlineAlert>
    )

  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Connect Google Drive"
        description={
          <div className="space-y-related">
            <p className="type-body">
              Google opens in a new window. ctxpipe gets access only to the
              files that you pick in the next step, and it only reads them.
            </p>
            <p className="type-body">
              <strong className="font-medium text-foreground">
                Everyone in a Workspace can read the files that you pick for it
              </strong>
              , even people who cannot open them in Google Drive.
            </p>
          </div>
        }
      />
      {connectionId ? (
        <InlineAlert variant="warning">
          Google does not accept the access of this connection any more. Connect
          again with the same Google account.
        </InlineAlert>
      ) : null}
      {problem ? <InlineAlert variant="error">{problem}</InlineAlert> : null}
      <Button
        variant="primary"
        isPending={connect.isPending}
        onPress={() => connect.mutate()}
      >
        Connect Google Drive
      </Button>
    </div>
  )
}
