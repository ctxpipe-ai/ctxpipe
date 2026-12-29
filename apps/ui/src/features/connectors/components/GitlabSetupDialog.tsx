"use client"

import { IconBrandGitlab } from "@tabler/icons-react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { CopyableBlock } from "@/components/ui/CopyableBlock"
import { ExternalLink } from "@/components/ui/ExternalLink"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { TextField } from "@/components/ui/TextField"
import { TitleBlock } from "@/components/ui/TitleBlock"

import {
  addGitlabSigningToken,
  connectGitlab,
  fetchGitlabConnectorStatus,
  gitlabConnectorKeys,
} from "../queries/gitlab-connector"
import {
  GitHostSetupDialog,
  type GitHostSetupDialogProps,
} from "./GitHostSetupDialog"
import { SetupInstructions } from "./SetupInstructions"

/**
 * Connect GitLab with an access token, add the webhook, then add repositories
 * and the merge request and issue mirror to Workspaces (ADR-085). The
 * connection holds auth only; each Workspace names its content in its sources.
 */
export function GitlabSetupDialog(props: GitHostSetupDialogProps) {
  const { orgSlug, connectionId } = props
  return (
    <GitHostSetupDialog
      {...props}
      host={{
        provider: "gitlab",
        name: "GitLab",
        icon: <IconBrandGitlab className="size-5 text-foreground" />,
        items: "merge requests and issues",
        description:
          "Connect GitLab, then add repositories, merge requests, and issues to your Workspaces.",
        pasteUrl:
          "Paste the HTTPS clone URL of the project, and merge the pull request that ctxpipe opens.",
        scope: "the projects and groups",
        statusKey: gitlabConnectorKeys.status,
        fetchStatus: fetchGitlabConnectorStatus,
      }}
      renderConnect={({ status, onConnected }) => (
        <ConnectStep
          orgSlug={orgSlug}
          connectionId={connectionId}
          revoked={status?.status === "revoked"}
          replacing={status?.status === "installed"}
          onConnected={onConnected}
        />
      )}
      renderWebhook={({ status, ...step }) => (
        <WebhookStep
          orgSlug={orgSlug}
          webhookUrl={status.webhookUrl}
          {...step}
        />
      )}
    />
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
