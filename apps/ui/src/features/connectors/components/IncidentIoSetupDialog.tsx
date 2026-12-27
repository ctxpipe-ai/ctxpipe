"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  INCIDENT_IO_REQUIRED_ROLES,
  INCIDENT_IO_WEBHOOK_EVENTS,
} from "backend/domain/workspace-sources/providers/incident-io"
import { Fragment, useState } from "react"

import { Button } from "@/components/ui/Button"
import { CopyableBlock } from "@/components/ui/CopyableBlock"
import { ExternalLink } from "@/components/ui/ExternalLink"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { InlineLoader } from "@/components/ui/InlineLoader"
import { Modal } from "@/components/ui/Modal"
import { TextField } from "@/components/ui/TextField"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { AddToWorkspacesStep } from "@/features/workspace-sources/AddToWorkspacesStep"
import type { OpenedPullRequest } from "@/features/workspace-sources/useAddToWorkspaces"
import { retryQuery } from "@/lib/api-result"

import {
  INCIDENT_IO_SETUP_STEPS,
  getIncidentIoSetupStep,
} from "../incident-io-setup-model"
import {
  type IncidentIoConnectorStatus,
  incidentIoConnectorKeys,
  connectincident.io,
  fetchIncidentIoConnectorStatus,
  saveIncidentIoWebhookSecret,
} from "../queries/incident-io-connector"
import { orgConnectionsKeys } from "../queries/org-connections"
import { IncidentIoMark } from "./IncidentIoMark"
import { ConnectorSetupFrame } from "./ConnectorSetupFrame"
import { ConnectorSetupStepper } from "./ConnectorSetupStepper"
import { SetupInstructions } from "./SetupInstructions"

type IncidentIoSetupDialogProps = {
  orgSlug: string
  connectionId?: string
  /** Open at the webhook step to paste the signing secret again. */
  replaceWebhook?: boolean
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onConnectionIdChange: (connectionId: string) => void
}

/**
 * Connect incident.io with an API key, add the webhook, then add incident.io
 * to Workspaces (ADR-050, ADR-088). The connection holds auth only; each
 * Workspace keeps its severities in its sources.
 */
export function IncidentIoSetupDialog({
  orgSlug,
  connectionId,
  replaceWebhook = false,
  isOpen,
  onOpenChange,
  onConnectionIdChange,
}: IncidentIoSetupDialogProps) {
  const queryClient = useQueryClient()
  const [replacing, setReplacing] = useState(replaceWebhook)
  const [pullRequests, setPullRequests] = useState<OpenedPullRequest[]>([])
  const workspacesDone = pullRequests.length > 0

  const statusQuery = useQuery({
    queryKey: incidentIoConnectorKeys.status(orgSlug, connectionId ?? ""),
    queryFn: () => fetchIncidentIoConnectorStatus(orgSlug, connectionId ?? ""),
    enabled: isOpen && Boolean(connectionId),
    retry: retryQuery,
  })
  const status = statusQuery.data
  const step = getIncidentIoSetupStep(status, {
    workspacesDone,
    replaceWebhook: replacing,
  })
  const stepIndex =
    step === "done"
      ? INCIDENT_IO_SETUP_STEPS.length
      : INCIDENT_IO_SETUP_STEPS.findIndex((candidate) => candidate.id === step)

  const body = (() => {
    if (connectionId && statusQuery.isPending) {
      return <InlineLoader label="Loading the incident.io connector" />
    }
    if (connectionId && (statusQuery.isError || !status)) {
      return (
        <div className="space-y-related">
          <InlineAlert variant="error">
            Could not load the incident.io connector.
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
          revoked={status?.status === "revoked"}
          onConnected={async (nextConnectionId) => {
            onConnectionIdChange(nextConnectionId)
            await Promise.all([
              queryClient.invalidateQueries({
                queryKey: incidentIoConnectorKeys.status(
                  orgSlug,
                  nextConnectionId,
                ),
              }),
              queryClient.invalidateQueries({
                queryKey: orgConnectionsKeys.list(orgSlug),
              }),
            ])
          }}
        />
      )
    }
    if (!connectionId || !status) return null
    if (step === "webhook") {
      return (
        <WebhookStep
          orgSlug={orgSlug}
          connectionId={connectionId}
          status={status}
          onSaved={() => setReplacing(false)}
        />
      )
    }
    if (step === "workspaces") {
      return (
        <AddToWorkspacesStep
          orgSlug={orgSlug}
          provider="incident-io"
          connectionId={connectionId}
          label="incident.io"
          description="the severities for each"
          items="the severities"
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
        icon={<IncidentIoMark className="size-5 text-foreground" />}
        title="Set up incident.io connector"
        description="Connect incident.io, then select the severities for each Workspace."
        onClose={() => onOpenChange(false)}
      >
        <ConnectorSetupStepper
          steps={INCIDENT_IO_SETUP_STEPS}
          currentIndex={stepIndex}
          mergeStep={workspacesDone ? { orgSlug, pullRequests } : undefined}
        />
        {body}
      </ConnectorSetupFrame>
    </Modal>
  )
}

function ConnectStep(props: {
  orgSlug: string
  connectionId?: string
  revoked: boolean
  onConnected: (connectionId: string) => Promise<void>
}) {
  const [apiKey, setApiKey] = useState("")
  const connect = useMutation({
    mutationFn: () =>
      connectIncidentIo(props.orgSlug, {
        apiKey: apiKey.trim(),
        ...(props.connectionId ? { connectionId: props.connectionId } : {}),
      }),
    onSuccess: async ({ connectionId }) => {
      setApiKey("")
      await props.onConnected(connectionId)
    },
  })

  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Connect incident.io"
        description="ctxpipe reads public incidents, their follow-ups, and their post-mortems. It never copies a private incident. It only reads with the key, and keeps it encrypted."
      />
      {props.revoked ? (
        <InlineAlert variant="warning">
          incident.io does not accept the saved key. Paste a new one.
        </InlineAlert>
      ) : null}
      <SetupInstructions>
        <li>
          In incident.io, open{" "}
          <ExternalLink href="https://app.incident.io/~/settings/api-keys">
            API keys
          </ExternalLink>{" "}
          and add a key.
        </li>
        <li>
          Select only these permissions:{" "}
          {INCIDENT_IO_REQUIRED_ROLES.map(({ role, name }, index) => (
            <Fragment key={role}>
              {index ? " and " : null}
              <strong className="font-medium text-foreground">{name}</strong>
            </Fragment>
          ))}
          . ctxpipe refuses a key that can change data.
        </li>
        <li>Copy the key, and paste it here. incident.io shows it one time.</li>
      </SetupInstructions>
      <TextField
        label="API key"
        type="password"
        value={apiKey}
        onChange={setApiKey}
        autoComplete="off"
      />
      {connect.isError ? (
        <InlineAlert variant="error">{connect.error.message}</InlineAlert>
      ) : null}
      <Button
        variant="primary"
        className="rounded-md"
        isDisabled={!apiKey.trim()}
        isPending={connect.isPending}
        onPress={() => connect.mutate()}
      >
        Connect incident.io
      </Button>
    </div>
  )
}

function WebhookStep(props: {
  orgSlug: string
  connectionId: string
  status: IncidentIoConnectorStatus
  onSaved: () => void
}) {
  const queryClient = useQueryClient()
  const [webhookSecret, setWebhookSecret] = useState("")
  const save = useMutation({
    mutationFn: () =>
      saveIncidentIoWebhookSecret(props.orgSlug, {
        connectionId: props.connectionId,
        webhookSecret: webhookSecret.trim(),
      }),
    onSuccess: async () => {
      setWebhookSecret("")
      props.onSaved()
      await queryClient.invalidateQueries({
        queryKey: incidentIoConnectorKeys.status(
          props.orgSlug,
          props.connectionId,
        ),
      })
    },
  })

  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Add the incident.io webhook"
        description="With the webhook, a changed incident reaches the Workspaces in about 10 minutes. To add it later, close this dialog: the connector card shows Add the webhook."
      />
      <SetupInstructions>
        <li>
          In incident.io, open{" "}
          <ExternalLink href="https://app.incident.io/~/settings/webhooks">
            Webhooks
          </ExternalLink>{" "}
          and add an endpoint.
        </li>
        <li className="space-y-pair">
          <p className="type-body">
            <strong className="font-medium text-foreground">
              Endpoint URL
            </strong>
            : paste this URL.
          </p>
          <CopyableBlock
            value={props.status.webhookUrl}
            wrap
            copyAriaLabel="Copy webhook URL"
            copiedAriaLabel="Webhook URL copied"
          />
        </li>
        <li className="space-y-pair">
          <p className="type-body">
            <strong className="font-medium text-foreground">Events</strong>:
            select only these events. The private event tells ctxpipe to remove
            an incident that became private.
          </p>
          <ul className="space-y-pair">
            {INCIDENT_IO_WEBHOOK_EVENTS.map((event) => (
              <li key={event}>
                <code className="font-mono text-xs break-all text-foreground">
                  {event}
                </code>
              </li>
            ))}
          </ul>
        </li>
        <li>
          Save the endpoint. Copy its signing secret, and paste it here. It
          starts with{" "}
          <code className="font-mono text-xs text-foreground">whsec_</code>.
        </li>
      </SetupInstructions>
      <TextField
        label="Signing secret"
        type="password"
        value={webhookSecret}
        onChange={setWebhookSecret}
        autoComplete="off"
      />
      {save.isError ? (
        <InlineAlert variant="error">{save.error.message}</InlineAlert>
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button
          variant="primary"
          className="rounded-md"
          isDisabled={!webhookSecret.trim()}
          isPending={save.isPending}
          onPress={() => save.mutate()}
        >
          Save signing secret
        </Button>
      </div>
    </div>
  )
}
