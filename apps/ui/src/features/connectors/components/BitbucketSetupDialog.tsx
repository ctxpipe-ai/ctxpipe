"use client"

import { IconBrandBitbucket } from "@tabler/icons-react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { CopyableBlock } from "@/components/ui/CopyableBlock"
import { ExternalLink } from "@/components/ui/ExternalLink"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { TextField } from "@/components/ui/TextField"
import { TitleBlock } from "@/components/ui/TitleBlock"

import {
  bitbucketConnectorKeys,
  connectBitbucket,
  fetchBitbucketConnectorStatus,
  saveBitbucketWebhookSecret,
} from "../queries/bitbucket-connector"
import {
  GitHostSetupDialog,
  type GitHostSetupDialogProps,
} from "./GitHostSetupDialog"
import { SetupInstructions } from "./SetupInstructions"

/**
 * Connect Bitbucket with an access token, add the webhook, then add
 * repositories and the pull request mirror to Workspaces (ADR-095). The
 * connection holds auth only; each Workspace names its content in its sources.
 */
export function BitbucketSetupDialog(props: GitHostSetupDialogProps) {
  const { orgSlug, connectionId } = props
  return (
    <GitHostSetupDialog
      {...props}
      host={{
        provider: "bitbucket",
        name: "Bitbucket",
        icon: <IconBrandBitbucket className="size-5 text-foreground" />,
        items: "pull requests",
        description:
          "Connect Bitbucket, then add repositories and pull requests to your Workspaces.",
        pasteUrl:
          "Paste the HTTPS URL of the repository, without a user name, and merge the pull request that ctxpipe opens.",
        scope: "the repositories",
        statusKey: bitbucketConnectorKeys.status,
        fetchStatus: fetchBitbucketConnectorStatus,
      }}
      renderConnect={({ status, onConnected }) => (
        <ConnectStep
          orgSlug={orgSlug}
          connectionId={connectionId}
          repository={status?.repository}
          revoked={status?.status === "revoked"}
          replacing={status?.status === "installed"}
          onConnected={onConnected}
        />
      )}
      renderWebhook={({ status, ...step }) => (
        <WebhookStep
          orgSlug={orgSlug}
          webhookUrl={status.webhookUrl}
          configured={status.webhookConfigured}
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
            . It belongs to no person. Project and workspace tokens need
            Bitbucket Premium. The{" "}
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
        mono
        description={
          <>
            One repository that the token can read, for example{" "}
            <code className="font-mono text-xs text-foreground">acme/web</code>.
            ctxpipe checks the token with it, and lists the other repositories
            of its workspace.
          </>
        }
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

/**
 * The webhooks of a connection share one secret. The browser makes it, so that
 * no answer of the server holds it.
 */
function WebhookStep(props: {
  orgSlug: string
  connectionId: string
  webhookUrl: string
  /** ctxpipe has a secret: a new one stops the webhooks that use it. */
  configured: boolean
  onSaved: () => void
  /** Go on without a new webhook. */
  onSkip: () => void
  onReplaceToken: () => void
}) {
  const queryClient = useQueryClient()
  const [secret, setSecret] = useState(() =>
    props.configured ? undefined : newSecret(),
  )
  const save = useMutation({
    mutationFn: (value: string) =>
      saveBitbucketWebhookSecret(props.orgSlug, {
        connectionId: props.connectionId,
        secret: value,
      }),
    onSuccess: async () => {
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
          webhook. Do this for each repository, with the same URL and secret.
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
        {secret ? (
          <li className="space-y-pair">
            <p className="type-body">
              <strong className="font-medium text-foreground">Secret</strong>:
              paste this secret. Keep it in your password manager for the next
              repository, because ctxpipe does not show it again.
            </p>
            <CopyableBlock
              value={secret}
              wrap
              copyAriaLabel="Copy webhook secret"
              copiedAriaLabel="Webhook secret copied"
            />
          </li>
        ) : (
          <li>
            <strong className="font-medium text-foreground">Secret</strong>:
            paste the secret of your first webhook. If you do not have it, make
            a new one. ctxpipe then refuses the old one, so put the new one in
            each webhook that you have.
          </li>
        )}
        <li>
          <strong className="font-medium text-foreground">Triggers</strong>:
          select Push for the repository. For the pull request, select Merged,
          Declined, and the comment events. Then save the webhook.
        </li>
      </SetupInstructions>
      {secret && props.configured ? (
        <InlineAlert variant="warning">
          After you save this secret, ctxpipe refuses each webhook that still
          has the old one.
        </InlineAlert>
      ) : null}
      {save.isError ? (
        <InlineAlert variant="error">{save.error.message}</InlineAlert>
      ) : null}
      <div className="flex flex-wrap gap-3">
        {secret ? (
          <>
            <Button
              variant="primary"
              className="rounded-md"
              isPending={save.isPending}
              onPress={() => save.mutate(secret)}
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
          </>
        ) : (
          <>
            <Button
              variant="primary"
              className="rounded-md"
              onPress={props.onSkip}
            >
              Continue to repositories
            </Button>
            <Button
              variant="secondary"
              className="rounded-md"
              onPress={() => setSecret(newSecret())}
            >
              Make a new secret
            </Button>
          </>
        )}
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

/** 32 random bytes as hexadecimal digits. */
const newSecret = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")
