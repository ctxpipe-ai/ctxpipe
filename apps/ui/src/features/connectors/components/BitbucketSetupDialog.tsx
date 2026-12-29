"use client"

import { IconBrandBitbucket } from "@tabler/icons-react"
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

import {
  addBitbucketWebhookSecret,
  connectBitbucket,
  fetchBitbucketConnectorStatus,
  bitbucketConnectorKeys,
} from "../queries/bitbucket-connector"
import { orgConnectionsKeys } from "../queries/org-connections"
import { ConnectorSetupFrame } from "./ConnectorSetupFrame"
import { ConnectorSetupStepper } from "./ConnectorSetupStepper"
import { SetupInstructions } from "./SetupInstructions"

const STEPS = [
  { id: "connect", label: "Connect Bitbucket" },
  { id: "webhook", label: "Add the webhook" },
  { id: "repositories", label: "Add repositories" },
  { id: "workspaces", label: "Add pull requests" },
] as const

type BitbucketSetupDialogProps = {
  orgSlug: string
  connectionId?: string
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onConnectionIdChange: (connectionId: string) => void
}

/**
 * Connect Bitbucket with an access token, add the webhook, then add repositories
 * and the pull request mirror to Workspaces (ADR-095). The
 * connection holds auth only; each Workspace names its content in its sources.
 */
export function BitbucketSetupDialog({
  orgSlug,
  connectionId,
  isOpen,
  onOpenChange,
  onConnectionIdChange,
}: BitbucketSetupDialogProps) {
  const queryClient = useQueryClient()
  // The step that the user opens again on a connection that works.
  const [reopened, setReopened] = useState<
    "connect" | "webhook" | "repositories" | "workspaces"
  >()
  const [pullRequests, setPullRequests] = useState<OpenedPullRequest[]>([])
  const done = pullRequests.length > 0
  const statusQuery = useQuery({
    queryKey: bitbucketConnectorKeys.status(orgSlug, connectionId ?? ""),
    queryFn: () => fetchBitbucketConnectorStatus(orgSlug, connectionId ?? ""),
    enabled: isOpen && Boolean(connectionId),
    retry: retryQuery,
  })
  const status = statusQuery.data
  const step =
    status?.status !== "installed"
      ? "connect"
      : (reopened ?? (status.webhookConfigured ? "repositories" : "webhook"))

  const body = (() => {
    if (connectionId && statusQuery.isPending) {
      return <InlineLoader label="Loading the Bitbucket connector" />
    }
    if (connectionId && (statusQuery.isError || !status)) {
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
          Could not load the Bitbucket connector.
        </InlineAlert>
      )
    }
    if (step === "connect" || !connectionId || !status) {
      return (
        <ConnectStep
          orgSlug={orgSlug}
          connectionId={connectionId}
          repository={status?.repository}
          revoked={status?.status === "revoked"}
          replacing={status?.status === "installed"}
          onConnected={async (nextConnectionId) => {
            setReopened(undefined)
            onConnectionIdChange(nextConnectionId)
            await Promise.all([
              queryClient.invalidateQueries({
                queryKey: bitbucketConnectorKeys.status(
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
    if (step === "webhook") {
      return (
        <WebhookStep
          orgSlug={orgSlug}
          connectionId={connectionId}
          webhookUrl={status.webhookUrl}
          onSaved={() => setReopened(undefined)}
          onSkip={() => setReopened("repositories")}
          onReplaceToken={() => setReopened("connect")}
        />
      )
    }
    // The merge step is the last item of the setup steps.
    if (done) return null
    if (step === "workspaces") {
      return (
        <AddToWorkspacesStep
          orgSlug={orgSlug}
          provider="bitbucket"
          connectionId={connectionId}
          label="Bitbucket"
          description="the repositories for each"
          items="the repositories"
          onDone={setPullRequests}
        />
      )
    }
    return (
      <div className="space-y-related">
        <TitleBlock
          size="step"
          title="Add repositories"
          description={
            status.webhookConfigured
              ? "ctxpipe can now read the private repositories that the token can read. A push to the default branch starts the indexing."
              : "ctxpipe can now read the private repositories that the token can read. Without the webhook, it looks for a push one time each hour."
          }
        />
        <SetupInstructions>
          <li>In a Workspace, open the Settings tab.</li>
          <li>Under Sources, select Add repositories, then Paste URL.</li>
          <li>
            Paste the HTTPS URL of the repository, without a user name, and
            merge the pull request that ctxpipe opens.
          </li>
        </SetupInstructions>
        <div className="flex flex-wrap gap-3">
          <Button
            variant="primary"
            className="rounded-md"
            onPress={() => setReopened("workspaces")}
          >
            Add pull requests
          </Button>
          <Button
            variant="secondary"
            className="rounded-md"
            onPress={() => setReopened("webhook")}
          >
            Add another webhook
          </Button>
          <Button
            variant="secondary"
            className="rounded-md"
            onPress={() => setReopened("connect")}
          >
            Replace token
          </Button>
        </div>
      </div>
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
        icon={<IconBrandBitbucket className="size-5 text-foreground" />}
        title="Set up Bitbucket connector"
        description="Connect Bitbucket, then add repositories and pull requests to your Workspaces."
        onClose={() => onOpenChange(false)}
      >
        <ConnectorSetupStepper
          steps={STEPS}
          currentIndex={
            done
              ? STEPS.length
              : STEPS.findIndex((candidate) => candidate.id === step)
          }
          mergeStep={done ? { orgSlug, pullRequests } : undefined}
        />
        {body}
      </ConnectorSetupFrame>
    </Modal>
  )
}

/** Paste the access token. With a connection, it replaces the saved token. */
function ConnectStep(props: {
  orgSlug: string
  connectionId?: string
  /** The repository that the saved token was checked with. */
  repository?: string
  /** Bitbucket refuses the saved token. */
  revoked: boolean
  /** The saved token works, and the user replaces it before its last day. */
  replacing: boolean
  onConnected: (connectionId: string) => Promise<void>
}) {
  const [accessToken, setAccessToken] = useState("")
  const [repository, setRepository] = useState(props.repository ?? "")
  const connect = useMutation({
    mutationFn: () =>
      connectBitbucket(props.orgSlug, {
        accessToken: accessToken.trim(),
        repository: repository.trim(),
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
        title={
          props.replacing ? "Replace the access token" : "Connect Bitbucket"
        }
        description={
          <>
            Create an{" "}
            <ExternalLink href="https://support.atlassian.com/bitbucket-cloud/docs/access-tokens/">
              access token
            </ExternalLink>{" "}
            for a repository, a project, or a workspace, with only{" "}
            <strong className="font-medium text-foreground">
              Repositories: Read
            </strong>{" "}
            and{" "}
            <strong className="font-medium text-foreground">
              Pull requests: Read
            </strong>
            . Project and workspace tokens need Bitbucket Premium. The{" "}
            <ExternalLink href="https://support.atlassian.com/bitbucket-cloud/docs/api-tokens/">
              API token
            </ExternalLink>{" "}
            of a bot user works on each plan. ctxpipe only reads with the token,
            and keeps it encrypted.
          </>
        }
      />
      {props.replacing ? (
        <p className="type-body text-muted-foreground">
          The saved token works until ctxpipe accepts the new one. The webhooks
          stay.
        </p>
      ) : null}
      {props.revoked ? (
        <InlineAlert variant="warning">
          Bitbucket does not accept the saved token. Paste a new one.
        </InlineAlert>
      ) : null}
      <TextField
        label="Access token"
        type="password"
        value={accessToken}
        onChange={setAccessToken}
        autoComplete="off"
      />
      <TextField
        label="Repository"
        description="One repository that the token can read, for example acme/web. ctxpipe checks the token with it, and lists the other repositories of its workspace."
        value={repository}
        onChange={setRepository}
        autoComplete="off"
      />
      {connect.isError ? (
        <InlineAlert variant="error">{connect.error.message}</InlineAlert>
      ) : null}
      <Button
        variant="primary"
        className="rounded-md"
        isDisabled={!accessToken.trim() || !repository.trim()}
        isPending={connect.isPending}
        onPress={() => connect.mutate()}
      >
        {props.replacing ? "Replace token" : "Connect Bitbucket"}
      </Button>
    </div>
  )
}

function WebhookStep(props: {
  orgSlug: string
  connectionId: string
  webhookUrl: string
  onSaved: () => void
  /** Go on without a new webhook. */
  onSkip: () => void
  onReplaceToken: () => void
}) {
  const queryClient = useQueryClient()
  const [secret, setSecret] = useState("")
  const [path, setPath] = useState("")
  const save = useMutation({
    mutationFn: () =>
      addBitbucketWebhookSecret(props.orgSlug, {
        connectionId: props.connectionId,
        path: path.trim(),
        secret: secret.trim(),
      }),
    onSuccess: async () => {
      setSecret("")
      props.onSaved()
      await queryClient.invalidateQueries({
        queryKey: bitbucketConnectorKeys.status(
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
        title="Add the Bitbucket webhook"
        description="With the webhook, ctxpipe indexes a repository after each push, and updates a pull request after a merge, a decline, or a later comment. You can skip this step: the connector card then shows Add the webhook."
      />
      <SetupInstructions>
        <li>
          In Bitbucket, open Repository settings, then Webhooks, and select Add
          webhook. Do this for each repository.
        </li>
        <li className="space-y-pair">
          <p className="type-body">
            <strong className="font-medium text-foreground">URL</strong>: paste
            this URL.
          </p>
          <CopyableBlock
            value={props.webhookUrl}
            wrap
            copyAriaLabel="Copy webhook URL"
            copiedAriaLabel="Webhook URL copied"
          />
        </li>
        <li>
          <strong className="font-medium text-foreground">Secret</strong>:
          select Generate secret, and copy it. Bitbucket does not show it again.
        </li>
        <li>
          <strong className="font-medium text-foreground">Triggers</strong>:
          select Push for the repository. For the pull request, select Merged,
          Declined, and the comment events. Then save the webhook.
        </li>
      </SetupInstructions>
      <TextField
        label="Repository or workspace"
        description="The repository of the webhook, for example acme/web, or the workspace for a workspace webhook. A new secret replaces the one saved for the same name."
        value={path}
        onChange={setPath}
        autoComplete="off"
      />
      <TextField
        label="Webhook secret"
        description="16 characters or more."
        type="password"
        value={secret}
        onChange={setSecret}
        autoComplete="off"
      />
      {save.isError ? (
        <InlineAlert variant="error">{save.error.message}</InlineAlert>
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button
          variant="primary"
          className="rounded-md"
          isDisabled={!path.trim() || !secret.trim()}
          isPending={save.isPending}
          onPress={() => save.mutate()}
        >
          Save webhook secret
        </Button>
        <Button
          variant="secondary"
          className="rounded-md"
          onPress={props.onSkip}
        >
          Skip
        </Button>
        <Button
          variant="secondary"
          className="rounded-md"
          onPress={props.onReplaceToken}
        >
          Replace the access token
        </Button>
      </div>
    </div>
  )
}
