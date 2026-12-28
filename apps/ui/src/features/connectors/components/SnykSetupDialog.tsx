"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  SNYK_REGIONS,
  type SnykRegion,
} from "backend/domain/workspace-sources/providers/snyk"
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

import { orgConnectionsKeys } from "../queries/org-connections"
import {
  connectSnyk,
  snykConnectorKeys,
  fetchSnykConnectorStatus,
} from "../queries/snyk-connector"
import { SNYK_SETUP_STEPS, getSnykSetupStep } from "../snyk-setup-model"
import { ConnectorSetupFrame } from "./ConnectorSetupFrame"
import { ConnectorSetupStepper } from "./ConnectorSetupStepper"
import { SetupInstructions } from "./SetupInstructions"
import { SnykMark } from "./SnykMark"

type SnykSetupDialogProps = {
  orgSlug: string
  connectionId?: string
  /** Open a working connection at the token, to replace it. */
  reconnect?: boolean
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onConnectionIdChange: (connectionId: string) => void
}

/**
 * Connect Snyk with a token, then add Snyk to Workspaces (ADR-050, ADR-096).
 * The connection holds auth only; each Workspace keeps its projects in its
 * sources.
 */
export function SnykSetupDialog({
  orgSlug,
  connectionId,
  reconnect = false,
  isOpen,
  onOpenChange,
  onConnectionIdChange,
}: SnykSetupDialogProps) {
  const queryClient = useQueryClient()
  const [reconnecting, setReconnecting] = useState(reconnect)
  const [pullRequests, setPullRequests] = useState<OpenedPullRequest[]>([])
  const workspacesDone = pullRequests.length > 0

  const statusQuery = useQuery({
    queryKey: snykConnectorKeys.status(orgSlug, connectionId ?? ""),
    queryFn: () => fetchSnykConnectorStatus(orgSlug, connectionId ?? ""),
    enabled: isOpen && Boolean(connectionId),
    retry: retryQuery,
  })
  const status = statusQuery.data
  const step = getSnykSetupStep(status, {
    workspacesDone,
    reconnect: reconnecting,
  })
  const stepIndex =
    step === "done"
      ? SNYK_SETUP_STEPS.length
      : SNYK_SETUP_STEPS.findIndex((candidate) => candidate.id === step)

  const body = (() => {
    if (connectionId && statusQuery.isPending) {
      return <InlineLoader label="Loading the Snyk connector" />
    }
    if (connectionId && (statusQuery.isError || !status)) {
      return (
        <div className="space-y-related">
          <InlineAlert variant="error">
            Could not load the Snyk connector.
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
          savedRegion={status?.region}
          revoked={status?.status === "revoked"}
          onConnected={async (nextConnectionId) => {
            onConnectionIdChange(nextConnectionId)
            await Promise.all([
              queryClient.invalidateQueries({
                queryKey: snykConnectorKeys.status(orgSlug, nextConnectionId),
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
          provider="snyk"
          connectionId={connectionId}
          label="Snyk"
          description="the projects for each"
          items="the projects"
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
        icon={<SnykMark className="size-5 text-foreground" />}
        title="Set up Snyk connector"
        description="Connect Snyk, then select the projects for each Workspace."
        onClose={() => onOpenChange(false)}
      >
        <ConnectorSetupStepper
          steps={SNYK_SETUP_STEPS}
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
  /** The region of the connection. A reconnect cannot change it. */
  savedRegion?: SnykRegion
  revoked: boolean
  onConnected: (connectionId: string) => Promise<void>
}) {
  const [region, setRegion] = useState<SnykRegion>(
    props.savedRegion ?? "SNYK-US-01",
  )
  const [apiToken, setApiToken] = useState("")
  const connect = useMutation({
    mutationFn: () =>
      connectSnyk(props.orgSlug, {
        region,
        apiToken: apiToken.trim(),
        ...(props.connectionId ? { connectionId: props.connectionId } : {}),
      }),
    onSuccess: async ({ connectionId }) => {
      setApiToken("")
      await props.onConnected(connectionId)
    },
  })
  const { appUrl } = SNYK_REGIONS[region]

  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Connect Snyk"
        description="ctxpipe reads the risks that people accepted, and their reasons. It does not copy a list of open issues. It keeps the token encrypted. The Snyk API needs the Snyk Enterprise plan."
      />
      {props.revoked ? (
        <InlineAlert variant="warning">
          Snyk does not accept the saved token. Paste a new one.
        </InlineAlert>
      ) : null}
      {props.savedRegion ? (
        <TextField
          label="Snyk region"
          description="The region of this connection. For another region, add a new connection."
          value={regionLabel(region)}
          isReadOnly
        />
      ) : (
        <Select
          label="Snyk region"
          description="The address of your Snyk page shows it. A token works only in its own region."
          selectedKey={region}
          onSelectionChange={(key) => setRegion(key as SnykRegion)}
        >
          {(Object.keys(SNYK_REGIONS) as SnykRegion[]).map((id) => (
            <SelectItem key={id} id={id}>
              {regionLabel(id)}
            </SelectItem>
          ))}
        </Select>
      )}
      <SetupInstructions>
        <li>
          Open <ExternalLink href={appUrl}>Snyk</ExternalLink>, select your
          Group, and go to{" "}
          <strong className="font-medium text-foreground">
            Settings &gt; Service accounts
          </strong>
          .
        </li>
        <li>
          Create a service account with the role{" "}
          <strong className="font-medium text-foreground">Group Viewer</strong>.
          This role can only read.
        </li>
        <li>
          Copy the token, and paste it here. Snyk shows it one time. When it
          ends, the connector card asks you to reconnect.
        </li>
      </SetupInstructions>
      <TextField
        label="Service account token"
        description="A personal access token also works, but it ends after at most 90 days."
        type="password"
        value={apiToken}
        onChange={setApiToken}
        autoComplete="off"
      />
      {connect.isError ? (
        <InlineAlert variant="error">{connect.error.message}</InlineAlert>
      ) : null}
      <Button
        variant="primary"
        className="rounded-md"
        isDisabled={!apiToken.trim()}
        isPending={connect.isPending}
        onPress={() => connect.mutate()}
      >
        Connect Snyk
      </Button>
    </div>
  )
}

/** For example `SNYK-EU-01 (app.eu.snyk.io)`. */
const regionLabel = (region: SnykRegion) =>
  `${region} (${new URL(SNYK_REGIONS[region].appUrl).host})`
