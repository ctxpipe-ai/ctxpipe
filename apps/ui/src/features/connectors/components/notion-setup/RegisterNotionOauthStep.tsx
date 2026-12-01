"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { CopyableBlock } from "@/components/ui/CopyableBlock"
import { ExternalLink } from "@/components/ui/ExternalLink"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { TextField } from "@/components/ui/TextField"
import { TitleBlock } from "@/components/ui/TitleBlock"

import { displayOAuthCallbackUrl } from "../../lib/display-oauth-callback-url"
import {
  fetchNotionOauthApp,
  notionConnectorKeys,
  saveNotionOauthApp,
} from "../../queries/notion-connector"
import { SetupInstructions } from "../SetupInstructions"

type RegisterNotionOauthStepProps = {
  orgSlug: string
  connectionId: string
  onSaved?: () => void
}

/**
 * The Notion setup step of a self-hosted deployment where the admin creates a
 * public Notion OAuth integration and saves its credentials.
 */
export function RegisterNotionOauthStep({
  orgSlug,
  connectionId,
  onSaved,
}: RegisterNotionOauthStepProps) {
  const queryClient = useQueryClient()
  const meta = useQuery({
    queryKey: notionConnectorKeys.oauthApp(orgSlug, connectionId),
    queryFn: () => fetchNotionOauthApp(orgSlug, connectionId),
  })
  const [clientIdDraft, setClientIdDraft] = useState<string | null>(null)
  const [clientSecret, setClientSecret] = useState("")
  const clientId = clientIdDraft ?? meta.data?.oauthClientId ?? ""

  const save = useMutation({
    mutationFn: () =>
      saveNotionOauthApp(orgSlug, connectionId, {
        clientId: clientId.trim(),
        ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
      }),
    onSuccess: async () => {
      setClientSecret("")
      await queryClient.invalidateQueries({
        queryKey: notionConnectorKeys.oauthApp(orgSlug, connectionId),
      })
      onSaved?.()
    },
  })

  const callbackUrl = displayOAuthCallbackUrl(meta.data?.callbackUrl)

  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Register Notion OAuth app"
        description={
          <>
            This deployment needs its own Notion OAuth app. An internal
            (token-only) integration will not work. For a private install,
            choose{" "}
            <strong className="font-medium text-foreground">
              Selected workspaces only
            </strong>{" "}
            — do not list on the Marketplace.
          </>
        }
      />
      <SetupInstructions>
        <li>
          Create an{" "}
          <strong className="font-medium text-foreground">OAuth app</strong> in
          the{" "}
          <ExternalLink href="https://www.notion.so/profile/integrations">
            Notion integrations
          </ExternalLink>{" "}
          portal.
        </li>
        <li className="space-y-pair">
          <p className="type-body">
            Paste this{" "}
            <strong className="font-medium text-foreground">
              callback URL
            </strong>{" "}
            into the app&apos;s OAuth / redirect URI field:
          </p>
          <CopyableBlock
            value={callbackUrl}
            wrap
            copyAriaLabel="Copy callback URL"
            copiedAriaLabel="Callback URL copied"
          />
        </li>
        <li>
          Copy the{" "}
          <strong className="font-medium text-foreground">Client ID</strong> and{" "}
          <strong className="font-medium text-foreground">Client secret</strong>
          , paste them below, and save.
        </li>
      </SetupInstructions>
      <p className="type-body text-muted-foreground">
        After you save, you will add a webhook. The client secret is stored
        encrypted and is never shown again.
      </p>
      <TextField
        label="Client ID"
        value={clientId}
        onChange={setClientIdDraft}
        autoComplete="off"
      />
      <TextField
        label="Client secret"
        value={clientSecret}
        onChange={setClientSecret}
        type="password"
        autoComplete="off"
      />
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          className="rounded-md"
          isPending={save.isPending}
          isDisabled={
            meta.isPending || !clientId.trim() || !clientSecret.trim()
          }
          onPress={() => {
            void save.mutateAsync()
          }}
        >
          Save OAuth app
        </Button>
      </div>
      {save.error ? (
        <InlineAlert
          variant="error"
          title="Could not save the OAuth app"
          actions={
            <Button
              variant="secondary"
              className="rounded-md"
              isPending={save.isPending}
              onPress={() => {
                void save.mutateAsync()
              }}
            >
              Try again
            </Button>
          }
        >
          {save.error.message} Check the client ID and secret, then try again.
        </InlineAlert>
      ) : null}
    </div>
  )
}
