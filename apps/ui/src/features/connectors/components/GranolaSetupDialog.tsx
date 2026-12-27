"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { GRANOLA_WEBHOOK_EVENTS } from "backend/domain/workspace-sources/providers/granola"
import { useState } from "react"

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
  type GranolaConnectorStatus,
  granolaConnectorKeys,
  connectGranola,
  fetchGranolaConnectorStatus,
  saveGranolaWebhookSecret,
} from "../queries/granola-connector"
import { orgConnectionsKeys } from "../queries/org-connections"
import { getWebhookSetupStep, webhookSetupSteps } from "../webhook-setup-model"
import { ConnectorSetupFrame } from "./ConnectorSetupFrame"
import { ConnectorSetupStepper } from "./ConnectorSetupStepper"
import { GranolaMark } from "./GranolaMark"
import { SetupInstructions } from "./SetupInstructions"

type GranolaSetupDialogProps = {
  orgSlug: string
  connectionId?: string
  /** Open at the webhook step to paste the signing secret again. */
  replaceWebhook?: boolean
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onConnectionIdChange: (connectionId: string) => void
}

/**
 * Connect Granola with an API key, add the webhook, then add Granola
 * to Workspaces (ADR-050, ADR-092). The connection holds auth only; each
 * Workspace keeps its folders in its sources.
 */
export function GranolaSetupDialog({
  orgSlug,
  connectionId,
  replaceWebhook = false,
  isOpen,
  onOpenChange,
  onConnectionIdChange,
}: GranolaSetupDialogProps) {
  const queryClient = useQueryClient()
  const [replacing, setReplacing] = useState(replaceWebhook)
  const [pullRequests, setPullRequests] = useState<OpenedPullRequest[]>([])
  const workspacesDone = pullRequests.length > 0

  const statusQuery = useQuery({
    queryKey: granolaConnectorKeys.status(orgSlug, connectionId ?? ""),
    queryFn: () => fetchGranolaConnectorStatus(orgSlug, connectionId ?? ""),
    enabled: isOpen && Boolean(connectionId),
    retry: retryQuery,
  })
  const status = statusQuery.data
  const steps = webhookSetupSteps("Granola")
  const step = getWebhookSetupStep(status, {
    workspacesDone,
    replaceWebhook: replacing,
  })
  const stepIndex =
    step === "done"
      ? steps.length
      : steps.findIndex((candidate) => candidate.id === step)

  const body = (() => {
    if (connectionId && statusQuery.isPending) {
      return <InlineLoader label="Loading the Granola connector" />
    }
    if (connectionId && (statusQuery.isError || !status)) {
      return (
        <div className="space-y-related">
          <InlineAlert variant="error">
            Could not load the Granola connector.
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
          workspaceName={status?.workspaceName}
          revoked={status?.status === "revoked"}
          onConnected={async (nextConnectionId) => {
            onConnectionIdChange(nextConnectionId)
            await Promise.all([
              queryClient.invalidateQueries({
                queryKey: granolaConnectorKeys.status(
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
          provider="granola"
          connectionId={connectionId}
          label="Granola"
          description="the folders for each"
          items="the folders"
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
        icon={<GranolaMark className="size-5 text-foreground" />}
        title="Set up Granola connector"
        description="Connect Granola, then select the folders for each Workspace."
        onClose={() => onOpenChange(false)}
      >
        <ConnectorSetupStepper
          steps={steps}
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
  workspaceName?: string
  revoked: boolean
  onConnected: (connectionId: string) => Promise<void>
}) {
  const { connectionId } = props
  const [workspaceName, setWorkspaceName] = useState(props.workspaceName ?? "")
  const [apiKey, setApiKey] = useState("")
  const connect = useMutation({
    mutationFn: () =>
      connectGranola(props.orgSlug, {
        apiKey: apiKey.trim(),
        ...(connectionId
          ? { connectionId }
          : { workspaceName: workspaceName.trim() }),
      }),
    onSuccess: async (connected) => {
      setApiKey("")
      await props.onConnected(connected.connectionId)
    },
  })

  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Connect Granola"
        description="ctxpipe reads the meeting summaries of the folders that you select. It never copies a transcript or a private note. It only reads with the key, and keeps it encrypted."
      />
      {props.revoked ? (
        <InlineAlert variant="warning">
          Granola does not accept the saved key. Paste a new one.
        </InlineAlert>
      ) : null}
      <SetupInstructions>
        <li>
          In Granola, open{" "}
          <ExternalLink href="https://grano.la/app?path=%2Fsettings%2Fintegrations%2Fworkspace-api-keys">
            Connect → Workspace API keys
          </ExternalLink>{" "}
          and select{" "}
          <strong className="font-medium text-foreground">
            Create new key
          </strong>
          . You need the Business or Enterprise plan, and you must be a
          workspace admin.
        </li>
        <li>
          <strong className="font-medium text-foreground">Spaces</strong>:
          select only the spaces that hold the folders for ctxpipe.
        </li>
        <li>
          Generate the key, and paste it here. Do not use a personal API key:
          Granola adds your private notes to its answers. ctxpipe drops them,
          but a workspace key never gets them.
        </li>
      </SetupInstructions>
      <TextField
        label="Workspace name"
        description="Shows on the connector card and in the source settings."
        value={workspaceName}
        onChange={setWorkspaceName}
        isReadOnly={Boolean(connectionId)}
        maxLength={100}
        autoComplete="off"
      />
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
        isDisabled={!workspaceName.trim() || !apiKey.trim()}
        isPending={connect.isPending}
        onPress={() => connect.mutate()}
      >
        Connect Granola
      </Button>
    </div>
  )
}

function WebhookStep(props: {
  orgSlug: string
  connectionId: string
  status: GranolaConnectorStatus
  onSaved: () => void
}) {
  const queryClient = useQueryClient()
  const [webhookSecret, setWebhookSecret] = useState("")
  const save = useMutation({
    mutationFn: () =>
      saveGranolaWebhookSecret(props.orgSlug, {
        connectionId: props.connectionId,
        webhookSecret: webhookSecret.trim(),
      }),
    onSuccess: async () => {
      setWebhookSecret("")
      props.onSaved()
      await queryClient.invalidateQueries({
        queryKey: granolaConnectorKeys.status(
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
        title="Add the Granola webhook"
        description="With the webhook, a new or changed summary reaches the Workspaces in about 10 minutes. To add it later, close this dialog: the connector card shows Add the webhook."
      />
      <SetupInstructions>
        <li>
          In Granola, open{" "}
          <strong className="font-medium text-foreground">
            Connect → Webhooks
          </strong>{" "}
          and select{" "}
          <strong className="font-medium text-foreground">
            Set up a webhook
          </strong>
          .
        </li>
        <li className="space-y-pair">
          <p className="type-body">
            <strong className="font-medium text-foreground">Notes</strong>:
            select the notes of your folders.{" "}
            <strong className="font-medium text-foreground">Events</strong>:
            select these events.
          </p>
          <ul>
            {GRANOLA_WEBHOOK_EVENTS.map((event) => (
              <li key={event}>
                <code className="font-mono text-xs text-foreground">
                  {event}
                </code>
              </li>
            ))}
          </ul>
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
        <li>
          Create the webhook. Copy its signing secret, and paste it here.
          Granola shows it one time. It starts with{" "}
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
  )
}
