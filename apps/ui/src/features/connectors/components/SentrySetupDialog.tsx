"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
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

import { orgConnectionsKeys } from "../queries/org-connections"
import {
  connectSentry,
  fetchSentryConnectorStatus,
  type SentryConnectorStatus,
  sentryConnectorKeys,
} from "../queries/sentry-connector"
import {
  getSentrySetupStep,
  SENTRY_SETUP_STEPS,
  type SentrySetupStep,
} from "../sentry-setup-model"
import { ConnectorSetupFrame } from "./ConnectorSetupFrame"
import { ConnectorSetupStepper } from "./ConnectorSetupStepper"
import { SentryMark } from "./SentryMark"
import { SetupInstructions } from "./SetupInstructions"

type SentrySetupDialogProps = {
  orgSlug: string
  connectionId?: string
  /** The step to open for a working connection. */
  openAt?: SentrySetupStep
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onConnectionIdChange: (connectionId: string) => void
}

/**
 * Connect Sentry with the credentials of an internal integration, add the
 * webhook URL to the integration, then add Sentry to Workspaces (ADR-050,
 * ADR-084). The connection holds auth only; each Workspace keeps its projects
 * in its sources.
 */
export function SentrySetupDialog({
  orgSlug,
  connectionId,
  openAt = "workspaces",
  isOpen,
  onOpenChange,
  onConnectionIdChange,
}: SentrySetupDialogProps) {
  const queryClient = useQueryClient()
  const [wanted, setWanted] = useState(openAt)
  const [pullRequests, setPullRequests] = useState<OpenedPullRequest[]>([])
  const workspacesDone = pullRequests.length > 0

  const statusQuery = useQuery({
    queryKey: sentryConnectorKeys.status(orgSlug, connectionId ?? ""),
    queryFn: () => fetchSentryConnectorStatus(orgSlug, connectionId ?? ""),
    enabled: isOpen && Boolean(connectionId),
    retry: retryQuery,
  })
  const status = statusQuery.data
  const step = getSentrySetupStep(status?.status, { wanted, workspacesDone })
  const stepIndex =
    step === "done"
      ? SENTRY_SETUP_STEPS.length
      : SENTRY_SETUP_STEPS.findIndex((candidate) => candidate.id === step)

  const body = (() => {
    if (connectionId && statusQuery.isPending) {
      return <InlineLoader label="Loading the Sentry connector" />
    }
    if (connectionId && (statusQuery.isError || !status)) {
      return (
        <div className="space-y-related">
          <InlineAlert variant="error">
            Could not load the Sentry connector.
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
          organizationSlug={status?.organizationSlug}
          revoked={status?.status === "revoked"}
          onConnected={async (nextConnectionId) => {
            setWanted("webhook")
            onConnectionIdChange(nextConnectionId)
            await Promise.all([
              queryClient.invalidateQueries({
                queryKey: sentryConnectorKeys.status(orgSlug, nextConnectionId),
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
          status={status}
          onContinue={() => setWanted("workspaces")}
        />
      )
    }
    if (step === "workspaces") {
      return (
        <AddToWorkspacesStep
          orgSlug={orgSlug}
          provider="sentry"
          connectionId={connectionId}
          label="Sentry"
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
        icon={<SentryMark className="size-5 text-foreground" />}
        title="Set up Sentry connector"
        description="Connect Sentry, then select the projects for each Workspace."
        onClose={() => onOpenChange(false)}
      >
        <ConnectorSetupStepper
          steps={SENTRY_SETUP_STEPS}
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
  organizationSlug?: string
  revoked: boolean
  onConnected: (connectionId: string) => Promise<void>
}) {
  const [organizationSlug, setOrganizationSlug] = useState(
    props.organizationSlug ?? "",
  )
  const reconnect = Boolean(props.connectionId)
  const [apiToken, setApiToken] = useState("")
  const [clientSecret, setClientSecret] = useState("")
  const connect = useMutation({
    mutationFn: () =>
      connectSentry(props.orgSlug, {
        organizationSlug: organizationSlug.trim(),
        apiToken: apiToken.trim(),
        ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
        ...(props.connectionId ? { connectionId: props.connectionId } : {}),
      }),
    onSuccess: async ({ connectionId }) => {
      setApiToken("")
      setClientSecret("")
      await props.onConnected(connectionId)
    },
  })

  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Connect Sentry"
        description={
          reconnect
            ? "Paste a new token of the internal integration in Sentry. ctxpipe only reads with the token, and keeps it encrypted."
            : "Create an internal integration in Sentry, and paste its credentials. ctxpipe only reads with the token, and keeps both values encrypted."
        }
      />
      {props.revoked ? (
        <InlineAlert variant="warning">
          Sentry does not accept the saved token. Paste a new token.
        </InlineAlert>
      ) : null}
      {reconnect ? (
        <SetupInstructions>
          <li>
            In Sentry, open{" "}
            <ExternalLink href="https://sentry.io/orgredirect/organizations/:orgslug/settings/developer-settings/">
              Custom Integrations
            </ExternalLink>{" "}
            in the organization settings, then open the internal integration of
            ctxpipe.
          </li>
          <li>
            Create a new token and copy it. Sentry shows it for a short time
            only.
          </li>
        </SetupInstructions>
      ) : (
        <SetupInstructions>
          <li>
            In Sentry, open{" "}
            <ExternalLink href="https://sentry.io/orgredirect/organizations/:orgslug/settings/developer-settings/">
              Custom Integrations
            </ExternalLink>{" "}
            in the organization settings, and create an{" "}
            <strong className="font-medium text-foreground">
              internal integration
            </strong>
            . Leave the webhook fields empty for now.
          </li>
          <li>
            <strong className="font-medium text-foreground">Permissions</strong>
            : set{" "}
            <strong className="font-medium text-foreground">Project</strong>,{" "}
            <strong className="font-medium text-foreground">
              Issue & Event
            </strong>{" "}
            and{" "}
            <strong className="font-medium text-foreground">
              Organization
            </strong>{" "}
            to <strong className="font-medium text-foreground">Read</strong>.
            ctxpipe refuses a token with more permissions.
          </li>
          <li>
            Save the integration, then copy the token and the client secret.
            Sentry shows them for a short time only.
          </li>
        </SetupInstructions>
      )}
      <TextField
        label="Organization slug"
        description="The name in your Sentry URL, for example acme in acme.sentry.io."
        value={organizationSlug}
        onChange={setOrganizationSlug}
        isReadOnly={reconnect}
        autoComplete="off"
      />
      <TextField
        label="Token"
        type="password"
        value={apiToken}
        onChange={setApiToken}
        autoComplete="off"
      />
      <TextField
        label={reconnect ? "Client secret (optional)" : "Client secret"}
        description={
          reconnect
            ? "Leave it empty to keep the saved secret. Paste it only if you changed it in Sentry."
            : undefined
        }
        type="password"
        value={clientSecret}
        onChange={setClientSecret}
        autoComplete="off"
      />
      {connect.isError ? (
        <InlineAlert variant="error">{connect.error.message}</InlineAlert>
      ) : null}
      <Button
        variant="primary"
        className="rounded-md"
        isDisabled={
          !organizationSlug.trim() ||
          !apiToken.trim() ||
          (!reconnect && !clientSecret.trim())
        }
        isPending={connect.isPending}
        onPress={() => connect.mutate()}
      >
        Connect Sentry
      </Button>
    </div>
  )
}

function WebhookStep(props: {
  status: SentryConnectorStatus
  onContinue: () => void
}) {
  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Add the Sentry webhook"
        description="With the webhook, a changed issue reaches the Workspaces in about 10 minutes. Without it, issues sync once a day. The connector card shows these steps again."
      />
      <SetupInstructions>
        <li>
          In Sentry, open your{" "}
          <ExternalLink
            href={`https://${encodeURIComponent(props.status.organizationSlug)}.sentry.io/settings/developer-settings/`}
          >
            internal integration
          </ExternalLink>
          .
        </li>
        <li className="space-y-pair">
          <p className="type-body">
            <strong className="font-medium text-foreground">Webhook URL</strong>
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
          <strong className="font-medium text-foreground">Webhooks</strong>:
          select <strong className="font-medium text-foreground">Issues</strong>{" "}
          only. ctxpipe does not use the other events. Then save the
          integration.
        </li>
      </SetupInstructions>
      <Button
        variant="primary"
        className="rounded-md"
        onPress={props.onContinue}
      >
        Continue
      </Button>
    </div>
  )
}
