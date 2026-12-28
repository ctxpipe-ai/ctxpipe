"use client"

import { IconBrandGitlab } from "@tabler/icons-react"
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
  addGitlabSigningToken,
  connectGitlab,
  fetchGitlabConnectorStatus,
  gitlabConnectorKeys,
} from "../queries/gitlab-connector"
import { orgConnectionsKeys } from "../queries/org-connections"
import { ConnectorSetupFrame } from "./ConnectorSetupFrame"
import { ConnectorSetupStepper } from "./ConnectorSetupStepper"
import { SetupInstructions } from "./SetupInstructions"

const STEPS = [
  { id: "connect", label: "Connect GitLab" },
  { id: "webhook", label: "Add the webhook" },
  { id: "repositories", label: "Add repositories" },
  { id: "workspaces", label: "Add merge requests and issues" },
] as const

type GitlabSetupDialogProps = {
  orgSlug: string
  connectionId?: string
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onConnectionIdChange: (connectionId: string) => void
}

/**
 * Connect GitLab with an access token, add the webhook, then add repositories
 * and the merge request and issue mirror to Workspaces (ADR-085). The
 * connection holds auth only; each Workspace names its content in its sources.
 */
export function GitlabSetupDialog({
  orgSlug,
  connectionId,
  isOpen,
  onOpenChange,
  onConnectionIdChange,
}: GitlabSetupDialogProps) {
  const queryClient = useQueryClient()
  // The step that the user opens again on a connection that works.
  const [reopened, setReopened] = useState<
    "connect" | "webhook" | "repositories" | "workspaces"
  >()
  const [pullRequests, setPullRequests] = useState<OpenedPullRequest[]>([])
  const done = pullRequests.length > 0
  const statusQuery = useQuery({
    queryKey: gitlabConnectorKeys.status(orgSlug, connectionId ?? ""),
    queryFn: () => fetchGitlabConnectorStatus(orgSlug, connectionId ?? ""),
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
      return <InlineLoader label="Loading the GitLab connector" />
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
          Could not load the GitLab connector.
        </InlineAlert>
      )
    }
    if (step === "connect" || !connectionId || !status) {
      return (
        <ConnectStep
          orgSlug={orgSlug}
          connectionId={connectionId}
          revoked={status?.status === "revoked"}
          replacing={status?.status === "installed"}
          onConnected={async (nextConnectionId) => {
            setReopened(undefined)
            onConnectionIdChange(nextConnectionId)
            await Promise.all([
              queryClient.invalidateQueries({
                queryKey: gitlabConnectorKeys.status(orgSlug, nextConnectionId),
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
          provider="gitlab"
          connectionId={connectionId}
          label="GitLab"
          description="the projects and groups for each"
          items="the projects and groups"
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
            Paste the HTTPS clone URL of the project, and merge the pull request
            that ctxpipe opens.
          </li>
        </SetupInstructions>
        <div className="flex flex-wrap gap-3">
          <Button
            variant="primary"
            className="rounded-md"
            onPress={() => setReopened("workspaces")}
          >
            Add merge requests and issues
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
        icon={<IconBrandGitlab className="size-5 text-foreground" />}
        title="Set up GitLab connector"
        description="Connect GitLab, then add repositories, merge requests, and issues to your Workspaces."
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
  /** GitLab refuses the saved token. */
  revoked: boolean
  /** The saved token works, and the user replaces it before its last day. */
  replacing: boolean
  onConnected: (connectionId: string) => Promise<void>
}) {
  const [accessToken, setAccessToken] = useState("")
  const connect = useMutation({
    mutationFn: () =>
      connectGitlab(props.orgSlug, {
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
        title={props.replacing ? "Replace the access token" : "Connect GitLab"}
        description={
          <>
            Create an{" "}
            <ExternalLink href="https://docs.gitlab.com/security/tokens/">
              access token
            </ExternalLink>{" "}
            on gitlab.com with only the{" "}
            <code className="font-mono text-xs text-foreground">read_api</code>{" "}
            and{" "}
            <code className="font-mono text-xs text-foreground">
              read_repository
            </code>{" "}
            scopes and the Reporter role. Use a group access token, or the token
            of a bot user. ctxpipe only reads with the token, and keeps it
            encrypted.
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
          GitLab does not accept the saved token. Paste a new one.
        </InlineAlert>
      ) : null}
      <TextField
        label="Access token"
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
        {props.replacing ? "Replace token" : "Connect GitLab"}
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
  const [signingToken, setSigningToken] = useState("")
  const [path, setPath] = useState("")
  const save = useMutation({
    mutationFn: () =>
      addGitlabSigningToken(props.orgSlug, {
        connectionId: props.connectionId,
        path: path.trim(),
        signingToken: signingToken.trim(),
      }),
    onSuccess: async () => {
      setSigningToken("")
      props.onSaved()
      await queryClient.invalidateQueries({
        queryKey: gitlabConnectorKeys.status(props.orgSlug, props.connectionId),
      })
    },
  })

  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Add the GitLab webhook"
        description="With the webhook, ctxpipe indexes a repository after each push, and updates a merge request or issue after each change. You can skip this step: the connector card then shows Add the webhook."
      />
      <SetupInstructions>
        <li>
          In GitLab, open Settings, then Webhooks, of your group. Without group
          webhooks (Premium and Ultimate), add one webhook in each project.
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
          <strong className="font-medium text-foreground">Signing token</strong>
          : select Generate signing token, and copy it. GitLab shows it one
          time.
        </li>
        <li>
          <strong className="font-medium text-foreground">Trigger</strong>:
          select Push events, Comments, Issues events, and Merge request events.
          Then save the webhook.
        </li>
      </SetupInstructions>
      <TextField
        label="Project or group path"
        description="The path of the webhook's project or group, for example acme/platform. A new signing token replaces the one saved for the same path."
        value={path}
        onChange={setPath}
        autoComplete="off"
      />
      <TextField
        label="Signing token"
        description="It starts with whsec_."
        type="password"
        value={signingToken}
        onChange={setSigningToken}
        autoComplete="off"
      />
      {save.isError ? (
        <InlineAlert variant="error">{save.error.message}</InlineAlert>
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button
          variant="primary"
          className="rounded-md"
          isDisabled={!path.trim() || !signingToken.trim()}
          isPending={save.isPending}
          onPress={() => save.mutate()}
        >
          Save signing token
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
