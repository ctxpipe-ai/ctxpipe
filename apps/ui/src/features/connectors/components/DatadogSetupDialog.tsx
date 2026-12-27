"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  DATADOG_REQUIRED_SCOPES,
  DATADOG_SITES,
  type DatadogSite,
} from "backend/domain/workspace-sources/providers/datadog"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { ExternalLink } from "@/components/ui/ExternalLink"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { InlineLoader } from "@/components/ui/InlineLoader"
import { Modal } from "@/components/ui/Modal"
import { Select, SelectItem } from "@/components/ui/Select"
import { TextField } from "@/components/ui/TextField"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { AddToWorkspacesStep } from "@/features/workspace-sources/AddToWorkspacesStep"
import type { OpenedPullRequest } from "@/features/workspace-sources/useAddToWorkspaces"
import { retryQuery } from "@/lib/api-result"

import {
  DATADOG_SETUP_STEPS,
  getDatadogSetupStep,
} from "../datadog-setup-model"
import {
  connectDatadog,
  datadogConnectorKeys,
  fetchDatadogConnectorStatus,
} from "../queries/datadog-connector"
import { orgConnectionsKeys } from "../queries/org-connections"
import { ConnectorSetupFrame } from "./ConnectorSetupFrame"
import { ConnectorSetupStepper } from "./ConnectorSetupStepper"
import { DatadogMark } from "./DatadogMark"
import { SetupInstructions } from "./SetupInstructions"

type DatadogSetupDialogProps = {
  orgSlug: string
  connectionId?: string
  /** Open a working connection at the token, to replace it. */
  replaceToken?: boolean
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onConnectionIdChange: (connectionId: string) => void
}

/**
 * Connect Datadog with an access token, then add Datadog to Workspaces
 * (ADR-050, ADR-087). The connection holds auth only; each Workspace keeps
 * its teams, services, and notebooks in its sources.
 */
export function DatadogSetupDialog({
  orgSlug,
  connectionId,
  replaceToken = false,
  isOpen,
  onOpenChange,
  onConnectionIdChange,
}: DatadogSetupDialogProps) {
  const queryClient = useQueryClient()
  const [replacing, setReplacing] = useState(replaceToken)
  const [pullRequests, setPullRequests] = useState<OpenedPullRequest[]>([])
  const workspacesDone = pullRequests.length > 0

  const statusQuery = useQuery({
    queryKey: datadogConnectorKeys.status(orgSlug, connectionId ?? ""),
    queryFn: () => fetchDatadogConnectorStatus(orgSlug, connectionId ?? ""),
    enabled: isOpen && Boolean(connectionId),
    retry: retryQuery,
  })
  const status = statusQuery.data
  const step = getDatadogSetupStep(status, {
    workspacesDone,
    replaceToken: replacing,
  })
  const stepIndex =
    step === "done"
      ? DATADOG_SETUP_STEPS.length
      : DATADOG_SETUP_STEPS.findIndex((candidate) => candidate.id === step)

  const body = (() => {
    if (connectionId && statusQuery.isPending) {
      return <InlineLoader label="Loading the Datadog connector" />
    }
    if (connectionId && (statusQuery.isError || !status)) {
      return (
        <div className="space-y-related">
          <InlineAlert variant="error">
            Could not load the Datadog connector.
          </InlineAlert>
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
    if (step === "connect") {
      return (
        <ConnectStep
          orgSlug={orgSlug}
          connectionId={connectionId}
          savedSite={status?.site}
          revoked={status?.status === "revoked"}
          onConnected={async (nextConnectionId) => {
            onConnectionIdChange(nextConnectionId)
            await Promise.all([
              queryClient.invalidateQueries({
                queryKey: datadogConnectorKeys.status(
                  orgSlug,
                  nextConnectionId,
                ),
              }),
              queryClient.invalidateQueries({
                queryKey: orgConnectionsKeys.list(orgSlug),
              }),
            ])
            setReplacing(false)
          }}
        />
      )
    }
    if (step === "workspaces" && connectionId) {
      return (
        <AddToWorkspacesStep
          orgSlug={orgSlug}
          provider="datadog"
          connectionId={connectionId}
          label="Datadog"
          description="the teams, services, and notebooks for each"
          items="the teams, services, or notebooks"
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
        icon={<DatadogMark className="size-5 text-foreground" />}
        title="Set up Datadog connector"
        description="Connect Datadog, then select the teams, services, and notebooks for each Workspace."
        onClose={() => onOpenChange(false)}
      >
        <ConnectorSetupStepper
          steps={DATADOG_SETUP_STEPS}
          currentIndex={stepIndex}
          mergeStep={workspacesDone ? { orgSlug, pullRequests } : undefined}
        />
        {body}
      </ConnectorSetupFrame>
    </Modal>
  )
}

const siteLabel = (site: DatadogSite) =>
  `${DATADOG_SITES[site].label} (${site})`

function ConnectStep(props: {
  orgSlug: string
  connectionId?: string
  /** The site of the connection. A reconnect cannot change it. */
  savedSite?: DatadogSite
  revoked: boolean
  onConnected: (connectionId: string) => Promise<void>
}) {
  const [site, setSite] = useState<DatadogSite>(
    props.savedSite ?? "datadoghq.com",
  )
  const [accessToken, setAccessToken] = useState("")
  const connect = useMutation({
    mutationFn: () =>
      connectDatadog(props.orgSlug, {
        site,
        accessToken: accessToken.trim(),
        ...(props.connectionId ? { connectionId: props.connectionId } : {}),
      }),
    onSuccess: async ({ connectionId }) => {
      setAccessToken("")
      await props.onConnected(connectionId)
    },
  })

  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Connect Datadog"
        description="ctxpipe reads definitions only: services, monitors, SLOs, and notebooks. It reads no metrics, logs, or traces. It keeps the token encrypted."
      />
      {props.revoked ? (
        <InlineAlert variant="warning">
          Datadog does not accept the saved token. Paste a new one.
        </InlineAlert>
      ) : null}
      {props.savedSite ? (
        <TextField
          label="Datadog site"
          description="The site of this connection. For another site, add a new connection."
          value={siteLabel(site)}
          isReadOnly
        />
      ) : (
        <Select
          label="Datadog site"
          description="The site that you sign in to. The address of your Datadog page shows it."
          selectedKey={site}
          onSelectionChange={(key) => setSite(key as DatadogSite)}
        >
          {(Object.keys(DATADOG_SITES) as DatadogSite[]).map((id) => (
            <SelectItem key={id} id={id}>
              {siteLabel(id)}
            </SelectItem>
          ))}
        </Select>
      )}
      <SetupInstructions>
        <li>
          In Datadog, open{" "}
          <ExternalLink
            href={`${DATADOG_SITES[site].appUrl}/organization-settings/service-accounts`}
          >
            Service Accounts
          </ExternalLink>
          , and select or create an account that can read your teams.
        </li>
        <li>
          Under{" "}
          <strong className="font-medium text-foreground">Access Tokens</strong>
          , add a token with only these scopes:{" "}
          {DATADOG_REQUIRED_SCOPES.map((scope, index) => (
            <span key={scope}>
              {index > 0 ? ", " : null}
              <code className="font-mono text-xs text-foreground">{scope}</code>
            </span>
          ))}
          .
        </li>
        <li>
          Check the scopes in Datadog before you continue. ctxpipe finds a
          missing scope, but it cannot see if the token has more scopes.
        </li>
        <li>
          Copy the token, and paste it here. When it expires, the connector card
          asks you to reconnect.
        </li>
      </SetupInstructions>
      <TextField
        label="Access token"
        description="It starts with ddsat_. A personal access token (ddpat_) also works."
        type="password"
        value={accessToken}
        onChange={setAccessToken}
        autoComplete="off"
      />
      {connect.isError ? (
        <InlineAlert variant="error">{connect.error.message}</InlineAlert>
      ) : null}
      <Button
        variant="primary"
        className="rounded-md"
        isDisabled={!accessToken.trim()}
        isPending={connect.isPending}
        onPress={() => connect.mutate()}
      >
        Connect Datadog
      </Button>
    </div>
  )
}
