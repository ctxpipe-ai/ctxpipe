"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { CopyableBlock } from "@/components/ui/CopyableBlock"
import { ExternalLink } from "@/components/ui/ExternalLink"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { TextField } from "@/components/ui/TextField"
import { TitleBlock } from "@/components/ui/TitleBlock"

import { displayOAuthCallbackUrl } from "../lib/display-oauth-callback-url"
import {
  pagerdutyConnectorKeys,
  savePagerdutyOAuthApp,
} from "../queries/pagerduty-connector"
import { SetupInstructions } from "./SetupInstructions"

type PagerdutyRegisterOauthStepProps = {
  orgSlug: string
  connectionId: string
  oauthCallbackUrl: string
}

/**
 * The PagerDuty setup step of a self-hosted deployment. The admin creates a
 * scoped OAuth app in PagerDuty with the given callback URL and saves its
 * credentials here.
 */
export function PagerdutyRegisterOauthStep({
  orgSlug,
  connectionId,
  oauthCallbackUrl,
}: PagerdutyRegisterOauthStepProps) {
  const queryClient = useQueryClient()
  const [clientId, setClientId] = useState("")
  const [clientSecret, setClientSecret] = useState("")
  const callbackUrl = displayOAuthCallbackUrl(oauthCallbackUrl)

  const save = useMutation({
    mutationFn: () =>
      savePagerdutyOAuthApp(orgSlug, connectionId, {
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim(),
      }),
    onSuccess: async () => {
      setClientSecret("")
      await queryClient.invalidateQueries({
        queryKey: pagerdutyConnectorKeys.status(orgSlug, connectionId),
      })
    },
  })

  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Register PagerDuty OAuth app"
        description="Create a Scoped OAuth app for this deployment, then save its credentials here. ctxpipe creates the webhook subscription after you connect an account, so PagerDuty Events Integration stays off."
      />
      <SetupInstructions>
        <li>
          Open{" "}
          <ExternalLink href="https://developer.pagerduty.com/my-apps">
            PagerDuty App Registration
          </ExternalLink>
          , select{" "}
          <strong className="font-medium text-foreground">New App</strong>, and
          name it{" "}
          <strong className="font-medium text-foreground">ctxpipe</strong> or
          after this deployment.
        </li>
        <li>
          Under{" "}
          <strong className="font-medium text-foreground">Functionality</strong>
          , select{" "}
          <strong className="font-medium text-foreground">OAuth 2.0</strong>.
          Leave{" "}
          <strong className="font-medium text-foreground">
            Events Integration
          </strong>{" "}
          unselected, then continue.
        </li>
        <li className="space-y-pair">
          <p className="type-body">
            Choose{" "}
            <strong className="font-medium text-foreground">
              Scoped OAuth
            </strong>{" "}
            and register this redirect URL exactly:
          </p>
          <CopyableBlock
            value={callbackUrl}
            wrap
            label="Redirect URL"
            copyAriaLabel="Copy redirect URL"
            copiedAriaLabel="Redirect URL copied"
          />
        </li>
        <li className="space-y-pair">
          <p className="type-body">Grant only these permission scopes:</p>
          <div className="flex flex-wrap gap-2">
            {[
              "incidents.read",
              "services.read",
              "users.read",
              "webhook_subscriptions.read",
              "webhook_subscriptions.write",
            ].map((scope) => (
              <code
                key={scope}
                className="rounded-md border border-border bg-muted px-2 py-1 font-mono text-xs text-foreground"
              >
                {scope}
              </code>
            ))}
          </div>
        </li>
        <li>
          Select{" "}
          <strong className="font-medium text-foreground">Register App</strong>,
          then copy the generated client ID and client secret into the fields
          below. PagerDuty only shows the secret once.
        </li>
      </SetupInstructions>
      <TextField
        label="Client ID"
        value={clientId}
        onChange={setClientId}
        autoComplete="off"
      />
      <TextField
        label="Client secret"
        value={clientSecret}
        onChange={setClientSecret}
        type="password"
        autoComplete="off"
      />
      <Button
        variant="primary"
        className="rounded-md"
        isPending={save.isPending}
        isDisabled={!clientId.trim() || !clientSecret.trim()}
        onPress={() => void save.mutateAsync()}
      >
        Save OAuth app
      </Button>
      {save.error ? (
        <InlineAlert variant="error" title="Could not save the OAuth app">
          {save.error.message} Check the client ID and secret, then try again.
        </InlineAlert>
      ) : null}
    </div>
  )
}
