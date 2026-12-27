"use client"

import HyperDX from "@hyperdx/browser"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { InlineLoader } from "@/components/ui/InlineLoader"
import { Modal } from "@/components/ui/Modal"
import { AddToWorkspacesStep } from "@/features/workspace-sources/AddToWorkspacesStep"
import type { OpenedPullRequest } from "@/features/workspace-sources/useAddToWorkspaces"

import { useOAuthPopupResult } from "../../hooks/useOAuthPopupResult"
import {
  getLinearSetupCurrentIndex,
  getLinearSetupSteps,
  getLinearWizardBodyId,
} from "../../linear-setup-model"
import {
  fetchLinearConnectorStatus,
  fetchLinearOauthApp,
  linearConnectorKeys,
} from "../../queries/linear-connector"
import { ConnectorSetupFrame } from "../ConnectorSetupFrame"
import { ConnectorSetupStepper } from "../ConnectorSetupStepper"
import { LinearMark } from "../LinearMark"
import { LinearConnectStep } from "./LinearConnectStep"
import { RegisterLinearOauthStep } from "./RegisterLinearOauthStep"

type LinearSetupWizardProps = {
  orgSlug: string
  connectionId?: string
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onConnectionIdChange: (connectionId: string) => void
}

/**
 * Connect Linear, then choose the Workspaces that sync from it. Each chosen
 * Workspace gets a Linear source file under `sources/linear/` (ADR-050).
 */
export function LinearSetupWizard({
  orgSlug,
  connectionId,
  isOpen,
  onOpenChange,
  onConnectionIdChange,
}: LinearSetupWizardProps) {
  const queryClient = useQueryClient()
  const statusQuery = useQuery({
    queryKey: linearConnectorKeys.status(orgSlug, connectionId),
    queryFn: () => fetchLinearConnectorStatus(orgSlug, connectionId),
    enabled: isOpen && Boolean(connectionId),
  })
  const oauthQuery = useQuery({
    queryKey: linearConnectorKeys.oauthApp(orgSlug, connectionId),
    queryFn: () => fetchLinearOauthApp(orgSlug, connectionId),
    enabled: isOpen,
  })
  // The pull requests that the save opened. As in the other setups, the
  // dialog then shows the merge step.
  const [pullRequests, setPullRequests] = useState<OpenedPullRequest[]>([])
  if (!isOpen && pullRequests.length) setPullRequests([])
  const close = () => onOpenChange(false)

  useOAuthPopupResult({
    provider: "linear",
    orgSlug,
    isEnabled: isOpen,
    onConnected: (nextConnectionId) => {
      onConnectionIdChange(nextConnectionId)
      HyperDX.addAction("connector_connect", { connector: "linear" })
      void queryClient.invalidateQueries({
        queryKey: linearConnectorKeys.allStatusForOrg(orgSlug),
      })
    },
    onError: (error) => toast.error(error),
  })

  const oauthMeta = oauthQuery.data
  const setupSteps = getLinearSetupSteps(oauthMeta)
  const status = connectionId ? statusQuery.data : { isInstalled: false }
  const body = status ? getLinearWizardBodyId(status, oauthMeta) : "connect"
  const loading =
    (Boolean(connectionId) && statusQuery.isPending) || oauthQuery.isPending

  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isDismissable
      className="flex max-w-[min(92vw,720px)] flex-col"
    >
      <ConnectorSetupFrame
        icon={<LinearMark className="size-5 text-foreground" />}
        title="Set up Linear connector"
        description="Connect Linear, then select the teams and projects for each Workspace."
        onClose={close}
      >
        {status && !loading ? (
          <ConnectorSetupStepper
            steps={setupSteps}
            currentIndex={
              pullRequests.length
                ? setupSteps.length
                : getLinearSetupCurrentIndex(status, oauthMeta)
            }
            mergeStep={
              pullRequests.length ? { orgSlug, pullRequests } : undefined
            }
          />
        ) : null}

        {loading ? (
          <InlineLoader label="Loading the Linear connector" />
        ) : connectionId && statusQuery.isError ? (
          <div className="space-y-related">
            <p className="type-body text-destructive">
              Could not load Linear connector status.
            </p>
            <Button
              variant="secondary"
              className="rounded-md"
              onPress={() => void statusQuery.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : body === "register" && connectionId ? (
          <RegisterLinearOauthStep
            orgSlug={orgSlug}
            connectionId={connectionId}
          />
        ) : body === "connect" ? (
          <LinearConnectStep orgSlug={orgSlug} connectionId={connectionId} />
        ) : body === "workspaces" && pullRequests.length ? null : body ===
            "workspaces" && connectionId ? (
          <AddToWorkspacesStep
            orgSlug={orgSlug}
            provider="linear"
            connectionId={connectionId}
            label="Linear"
            description="the teams and projects for each"
            items="the teams"
            onDone={setPullRequests}
          />
        ) : (
          <p className="type-body text-destructive">
            The Linear connection identifier is missing. Close this dialog and
            reopen setup from the connector card.
          </p>
        )}
      </ConnectorSetupFrame>
    </Modal>
  )
}
