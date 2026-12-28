"use client"

import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { InlineLoader } from "@/components/ui/InlineLoader"
import { Modal } from "@/components/ui/Modal"
import { AddToWorkspacesStep } from "@/features/workspace-sources/AddToWorkspacesStep"
import type { OpenedPullRequest } from "@/features/workspace-sources/useAddToWorkspaces"

import { useOAuthPopupResult } from "../hooks/useOAuthPopupResult"
import {
  getPagerdutySetupCurrentIndex,
  getPagerdutySetupSteps,
  shouldShowPagerdutyRegisterStep,
} from "../pagerduty-setup-model"
import { orgConnectionsKeys } from "../queries/org-connections"
import {
  fetchPagerdutyConnectorStatus,
  pagerdutyConnectorKeys,
} from "../queries/pagerduty-connector"
import { ConnectorSetupFrame } from "./ConnectorSetupFrame"
import { ConnectorSetupStepper } from "./ConnectorSetupStepper"
import { PagerdutyConnectStep } from "./PagerdutyConnectStep"
import { PagerdutyMark } from "./PagerdutyMark"
import { PagerdutyRegisterOauthStep } from "./PagerdutyRegisterOauthStep"

type PagerdutySetupDialogProps = {
  orgSlug: string
  connectionId?: string
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onConnectionIdChange: (connectionId: string) => void
}

/**
 * Connect PagerDuty, then add it to Workspaces (ADR-050). The connection
 * holds auth only; each Workspace keeps its services in its sources.
 */
export function PagerdutySetupDialog({
  orgSlug,
  connectionId,
  isOpen,
  onOpenChange,
  onConnectionIdChange,
}: PagerdutySetupDialogProps) {
  const queryClient = useQueryClient()
  // A save always opens pull requests: the dialog then shows the merge step.
  const [pullRequests, setPullRequests] = useState<OpenedPullRequest[]>([])
  const workspacesDone = pullRequests.length > 0
  if (!isOpen && workspacesDone) setPullRequests([])

  useOAuthPopupResult({
    provider: "pagerduty",
    orgSlug,
    isEnabled: isOpen,
    onConnected: (nextConnectionId) => {
      onConnectionIdChange(nextConnectionId)
      void queryClient.invalidateQueries({
        queryKey: pagerdutyConnectorKeys.allStatusForOrg(orgSlug),
      })
      void queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
    },
    onError: (error) => toast.error(error),
  })

  const statusQuery = useQuery({
    queryKey: pagerdutyConnectorKeys.status(orgSlug, connectionId),
    queryFn: () => fetchPagerdutyConnectorStatus(orgSlug, connectionId),
    enabled: isOpen && Boolean(connectionId),
  })
  const status = statusQuery.data
  const oauthMeta = status
    ? {
        globalPagerdutyOAuthConfigured: status.globalPagerdutyOAuthConfigured,
        oauthAppSaved: status.oauthAppSaved,
      }
    : undefined
  const setupSteps = getPagerdutySetupSteps(oauthMeta)
  const setupStepIndex = status
    ? getPagerdutySetupCurrentIndex(status, oauthMeta, { workspacesDone })
    : 0

  const body = (() => {
    if (!connectionId) {
      return (
        <PagerdutyConnectStep orgSlug={orgSlug} connectionId={connectionId} />
      )
    }
    if (statusQuery.isPending) {
      return <InlineLoader label="Loading the PagerDuty connector" />
    }
    if (statusQuery.isError || !status) {
      return (
        <div className="space-y-related">
          <p className="type-body text-destructive">
            Could not load PagerDuty connector status.
          </p>
          <Button
            variant="secondary"
            className="rounded-md"
            onPress={() => void statusQuery.refetch()}
          >
            Retry
          </Button>
        </div>
      )
    }
    if (shouldShowPagerdutyRegisterStep(status, oauthMeta)) {
      return (
        <PagerdutyRegisterOauthStep
          orgSlug={orgSlug}
          connectionId={connectionId}
          oauthCallbackUrl={status.oauthCallbackUrl}
        />
      )
    }
    if (!status.isInstalled) {
      return (
        <PagerdutyConnectStep
          orgSlug={orgSlug}
          connectionId={connectionId}
          revoked={status.installationStatus === "revoked"}
        />
      )
    }
    if (!workspacesDone) {
      return (
        <AddToWorkspacesStep
          orgSlug={orgSlug}
          provider="pagerduty"
          connectionId={connectionId}
          label="PagerDuty"
          description="the services for each"
          items="the services"
          replacedConfigPullUrl={status.pendingConfigPullUrl}
          onDone={setPullRequests}
        />
      )
    }
    // The merge step is the last item of the setup steps.
    return null
  })()

  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isDismissable
      className="flex max-w-[min(92vw,720px)] flex-col"
    >
      <ConnectorSetupFrame
        icon={<PagerdutyMark className="size-5 text-foreground" />}
        title="Set up PagerDuty connector"
        description="Connect PagerDuty, then select the services for each Workspace."
        onClose={() => onOpenChange(false)}
      >
        {status || !connectionId ? (
          <ConnectorSetupStepper
            steps={setupSteps}
            currentIndex={setupStepIndex}
            mergeStep={workspacesDone ? { orgSlug, pullRequests } : undefined}
          />
        ) : null}
        {body}
      </ConnectorSetupFrame>
    </Modal>
  )
}
