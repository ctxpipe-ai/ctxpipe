"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { CopyableBlock } from "@/components/ui/CopyableBlock"
import { ExternalLink } from "@/components/ui/ExternalLink"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { TextField } from "@/components/ui/TextField"

import { displayOAuthCallbackUrl } from "../../lib/display-oauth-callback-url"
import {
  fetchLinearOauthApp,
  linearConnectorKeys,
  saveLinearOauthApp,
} from "../../queries/linear-connector"
import { SetupInstructions } from "../SetupInstructions"

type LinearOauthAppPanelProps = {
  orgSlug: string
  connectionId: string
}

/**
 * Saves or updates the Linear OAuth app of a self-hosted deployment: client
 * ID, client secret and webhook signing secret. It gives the redirect URIs to
 * copy into Linear.
 */
export function LinearOauthAppPanel({
  orgSlug,
  connectionId,
}: LinearOauthAppPanelProps) {
  const queryClient = useQueryClient()
  const meta = useQuery({
    queryKey: linearConnectorKeys.oauthApp(orgSlug, connectionId),
    queryFn: () => fetchLinearOauthApp(orgSlug, connectionId),
  })
  const [clientId, setClientId] = useState("")
  const [clientSecret, setClientSecret] = useState("")
  const [webhookSecret, setWebhookSecret] = useState("")

  const save = useMutation({
    mutationFn: () =>
      saveLinearOauthApp(orgSlug, connectionId, {
        clientId,
        ...(clientSecret ? { clientSecret } : {}),
        ...(webhookSecret ? { webhookSecret } : {}),
      }),
    onSuccess: async () => {
      setClientSecret("")
      setWebhookSecret("")
      await queryClient.invalidateQueries({
        queryKey: linearConnectorKeys.oauthApp(orgSlug, connectionId),
      })
    },
  })

  const callbackUrl = displayOAuthCallbackUrl(meta.data?.oauthCallbackUrl)
  const webhookUrl = displayOAuthCallbackUrl(meta.data?.linearWebhookUrl)
  const saved = Boolean(meta.data?.oauthAppSaved)

  return (
    <div className="space-y-related">
      {saved ? (
        <p className="type-body text-muted-foreground">
          Client ID{" "}
          <code className="rounded-md bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
            {meta.data?.oauthClientId}
          </code>{" "}
          is saved. Leave secrets empty to keep the current values.
        </p>
      ) : (
        <>
          <SetupInstructions>
            <li>
              Open{" "}
              <ExternalLink
                href={
                  meta.data?.linearCreateUrl ??
                  "https://linear.app/settings/api/applications/new"
                }
              >
                Create new application
              </ExternalLink>{" "}
              in Linear Settings → API.
            </li>
            <li className="space-y-pair">
              <p className="type-body">
                Fill{" "}
                <strong className="font-medium text-foreground">
                  Application name
                </strong>{" "}
                and{" "}
                <strong className="font-medium text-foreground">
                  Developer name
                </strong>
                . Paste this URL into{" "}
                <strong className="font-medium text-foreground">
                  Redirect URIs
                </strong>
                .
              </p>
              <CopyableBlock
                value={callbackUrl}
                wrap
                label="Redirect URIs"
                copyAriaLabel="Copy redirect URIs"
                copiedAriaLabel="Redirect URIs copied"
              />
            </li>
            <li className="space-y-pair">
              <p className="type-body">
                Turn{" "}
                <strong className="font-medium text-foreground">
                  Webhooks
                </strong>{" "}
                on. Paste this URL into{" "}
                <strong className="font-medium text-foreground">
                  Webhook URL
                </strong>
                . Copy{" "}
                <strong className="font-medium text-foreground">
                  Webhook signing secret
                </strong>{" "}
                from that same form — Linear fills it in before you create.
              </p>
              <CopyableBlock
                value={webhookUrl}
                wrap
                label="Webhook URL"
                copyAriaLabel="Copy webhook URL"
                copiedAriaLabel="Webhook URL copied"
              />
              <p className="type-body">
                Under{" "}
                <strong className="font-medium text-foreground">
                  Data change events
                </strong>
                , tick Issues, Comments, Documents, Projects, Initiatives, and
                the related update and attachment boxes. Under{" "}
                <strong className="font-medium text-foreground">
                  Authorization events
                </strong>
                , tick OAuth authorization events.
              </p>
            </li>
            <li>
              Click{" "}
              <strong className="font-medium text-foreground">Create</strong>.
              Linear then shows{" "}
              <strong className="font-medium text-foreground">Client ID</strong>{" "}
              and{" "}
              <strong className="font-medium text-foreground">
                Client secret
              </strong>
              . Paste those plus the webhook signing secret into the fields
              below.
            </li>
          </SetupInstructions>
          <p className="type-body text-muted-foreground">
            Secrets are stored encrypted and are not shown again after you save.
          </p>
        </>
      )}
      <TextField
        label="Client ID"
        value={clientId}
        onChange={setClientId}
        autoComplete="off"
      />
      <TextField
        label={saved ? "New client secret" : "Client secret"}
        value={clientSecret}
        onChange={setClientSecret}
        type="password"
        autoComplete="off"
      />
      <TextField
        label={saved ? "New webhook signing secret" : "Webhook signing secret"}
        value={webhookSecret}
        onChange={setWebhookSecret}
        type="password"
        autoComplete="off"
      />
      <Button
        variant="primary"
        className="rounded-md"
        isPending={save.isPending}
        isDisabled={
          meta.isPending ||
          !clientId ||
          (!saved && (!clientSecret || !webhookSecret))
        }
        onPress={() => void save.mutateAsync()}
      >
        {saved ? "Update OAuth app" : "Save OAuth app"}
      </Button>
      {save.error ? (
        <InlineAlert variant="error" title="Could not save OAuth app">
          {save.error.message} Try again, or check the client ID and secrets.
        </InlineAlert>
      ) : null}
    </div>
  )
}
