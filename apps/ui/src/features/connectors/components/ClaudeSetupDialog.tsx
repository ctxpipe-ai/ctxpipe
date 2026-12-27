"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { ExternalLink } from "@/components/ui/ExternalLink"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { InlineLoader } from "@/components/ui/InlineLoader"
import { Modal } from "@/components/ui/Modal"
import { TextField } from "@/components/ui/TextField"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { AddToWorkspacesStep } from "@/features/workspace-sources/AddToWorkspacesStep"
import type { OpenedPullRequest } from "@/features/workspace-sources/useAddToWorkspaces"
import { retryQuery } from "@/lib/api-result"

import { CLAUDE_SETUP_STEPS, getClaudeSetupStep } from "../claude-setup-model"
import {
  claudeConnectorKeys,
  connectClaude,
  fetchClaudeConnectorStatus,
} from "../queries/claude-connector"
import { orgConnectionsKeys } from "../queries/org-connections"
import { ClaudeMark } from "./ClaudeMark"
import { ConnectorSetupFrame } from "./ConnectorSetupFrame"
import { ConnectorSetupStepper } from "./ConnectorSetupStepper"
import { SetupInstructions } from "./SetupInstructions"

type ClaudeSetupDialogProps = {
  orgSlug: string
  connectionId?: string
  /** Open a working connection at the key, to replace it. */
  reconnect?: boolean
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onConnectionIdChange: (connectionId: string) => void
}

/**
 * Connect Claude with a Compliance Access Key, then add its artifacts to
 * Workspaces (ADR-050, ADR-093). The connection holds auth only; each
 * Workspace keeps its organization and its artifacts in its sources.
 */
export function ClaudeSetupDialog({
  orgSlug,
  connectionId,
  reconnect = false,
  isOpen,
  onOpenChange,
  onConnectionIdChange,
}: ClaudeSetupDialogProps) {
  const queryClient = useQueryClient()
  const [reconnecting, setReconnecting] = useState(reconnect)
  const [pullRequests, setPullRequests] = useState<OpenedPullRequest[]>([])
  const workspacesDone = pullRequests.length > 0

  const statusQuery = useQuery({
    queryKey: claudeConnectorKeys.status(orgSlug, connectionId ?? ""),
    queryFn: () => fetchClaudeConnectorStatus(orgSlug, connectionId ?? ""),
    enabled: isOpen && Boolean(connectionId),
    retry: retryQuery,
  })
  const status = statusQuery.data
  const step = getClaudeSetupStep(status, {
    workspacesDone,
    reconnect: reconnecting,
  })
  const stepIndex =
    step === "done"
      ? CLAUDE_SETUP_STEPS.length
      : CLAUDE_SETUP_STEPS.findIndex((candidate) => candidate.id === step)

  const body = (() => {
    if (connectionId && statusQuery.isPending) {
      return <InlineLoader label="Loading the Claude connector" />
    }
    if (connectionId && (statusQuery.isError || !status)) {
      return (
        <div className="space-y-related">
          <InlineAlert variant="error">
            Could not load the Claude connector.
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
                queryKey: claudeConnectorKeys.status(orgSlug, nextConnectionId),
              }),
              queryClient.invalidateQueries({
                queryKey: orgConnectionsKeys.list(orgSlug),
              }),
            ])
            setReconnecting(false)
          }}
        />
      )
    }
    if (step === "workspaces" && connectionId) {
      return (
        <AddToWorkspacesStep
          orgSlug={orgSlug}
          provider="claude"
          connectionId={connectionId}
          label="Claude artifacts"
          description="the artifacts for each"
          items="the artifacts"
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
        icon={<ClaudeMark className="size-5 text-foreground" />}
        title="Set up Claude artifacts connector"
        description="Connect Claude Enterprise, then select the shared artifacts for each Workspace."
        onClose={() => onOpenChange(false)}
      >
        <ConnectorSetupStepper
          steps={CLAUDE_SETUP_STEPS}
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
      connectClaude(props.orgSlug, {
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
        title="Connect Claude"
        description="You need a Claude Enterprise plan. ctxpipe reads only artifacts that are shared with your whole organization, and keeps the key encrypted."
      />
      {props.revoked ? (
        <InlineAlert variant="warning">
          Claude does not accept the saved key. Paste a new one.
        </InlineAlert>
      ) : null}
      <InlineAlert variant="warning">
        This key can read every chat, file, project, and session in the
        organizations that it covers. Claude has no smaller scope for artifacts.
        ctxpipe uses the key only to list and read artifacts.
      </InlineAlert>
      <SetupInstructions>
        <li>
          In Claude, open the{" "}
          <ExternalLink href="https://claude.ai/admin-settings/api-access">
            API settings
          </ExternalLink>{" "}
          as an owner. The primary owner must turn on the Compliance API.
        </li>
        <li>
          Create a key with only this scope:{" "}
          <code className="font-mono text-xs text-foreground">
            read:compliance_user_data
          </code>
          .
        </li>
        <li>
          Never use a key with the scope{" "}
          <code className="font-mono text-xs text-foreground">
            delete:compliance_user_data
          </code>
          . ctxpipe cannot see the scopes of a key, so check them in Claude.
        </li>
        <li>
          The key covers the organization where you create it. A key from
          admin.claude.com can cover all your organizations.
        </li>
        <li>Copy the key, and paste it here.</li>
      </SetupInstructions>
      <TextField
        label="Compliance Access Key"
        description="It starts with sk-ant-api01-."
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
        Connect Claude
      </Button>
    </div>
  )
}
