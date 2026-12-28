"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { CopyableBlock } from "@/components/ui/CopyableBlock"
import { ExternalLink } from "@/components/ui/ExternalLink"
import { TextField } from "@/components/ui/TextField"

import { displayOAuthCallbackUrl } from "../lib/display-oauth-callback-url"
import {
  atlassianConnectorKeys,
  fetchOrgAtlassianOauth,
  saveOrgAtlassianOauth,
} from "../queries/atlassian-connector"
import { AtlassianOauthAppSavedSection } from "./AtlassianOauthAppSavedSection"
import { SetupInstructions } from "./SetupInstructions"

type OrgAtlassianOauthPanelProps = {
  orgSlug: string
  connectionId: string
  /**
   * When true, render without the outer card chrome (e.g. wizard). When false, use the standalone
   * card for the connectors page.
   */
  embedded?: boolean
  /** The product of the connection. Jira needs only the identity of the user. */
  product?: "Confluence" | "Jira"
}

function AtlassianThreeLoSetupGuide({
  oauthCallbackUrl,
  product,
}: {
  oauthCallbackUrl?: string
  product: "Confluence" | "Jira"
}) {
  const scopeCode = (ch: string) => (
    <code className="rounded-md bg-muted/80 px-1 py-0.5 font-mono text-sm text-foreground">
      {ch}
    </code>
  )

  return (
    <>
      <SetupInstructions>
        <li>
          Go to the{" "}
          <ExternalLink href="https://developer.atlassian.com/console/myapps/create-3lo-app">
            Atlassian developer console
          </ExternalLink>{" "}
          and create an OAuth 2.0 (3LO) app with a name you prefer.
        </li>
        <li className="space-y-pair">
          <p className="type-body">
            Open{" "}
            <strong className="font-medium text-foreground">
              Authorization
            </strong>{" "}
            →{" "}
            <strong className="font-medium text-foreground">
              OAuth 2.0 (3LO)
            </strong>{" "}
            → <strong className="font-medium text-foreground">Add</strong>.
            Paste this callback URL, then save.
          </p>
          <CopyableBlock
            value={oauthCallbackUrl}
            wrap
            copyAriaLabel="Copy callback URL"
            copiedAriaLabel="Callback URL copied"
          />
        </li>
        <li className="space-y-pair">
          <p className="type-body">
            Under{" "}
            <strong className="font-medium text-foreground">Permissions</strong>
            ,{" "}
            <strong className="font-medium text-foreground">
              Add &amp; configure
            </strong>{" "}
            following scopes:
          </p>
          <ul className="list-disc space-y-related pl-5 *:type-body">
            <li>
              <span className="text-foreground">User identity:</span>{" "}
              {scopeCode("read:me")}
              {product === "Confluence" ? (
                <>, {scopeCode("read:account")}</>
              ) : null}
            </li>
            {product === "Confluence" ? (
              <>
                <li>
                  <span className="text-foreground">Confluence:</span>{" "}
                  {scopeCode("read:confluence-user")}
                </li>
                <li>
                  <span className="text-foreground">Jira:</span>{" "}
                  {scopeCode("read:jira-user")}
                </li>
              </>
            ) : null}
          </ul>
        </li>
        <li>
          Under{" "}
          <strong className="font-medium text-foreground">Settings</strong>,
          copy the{" "}
          <strong className="font-medium text-foreground">Client ID</strong> and{" "}
          <strong className="font-medium text-foreground">Secret</strong> and
          paste them into the fields below.
        </li>
      </SetupInstructions>
      <p className="type-body text-muted-foreground">
        The client secret is stored encrypted and is not shown again after you
        save.
      </p>
    </>
  )
}

/**
 * Saves the Atlassian OAuth app (client ID and secret) of a self-hosted
 * deployment, and gives the callback URL to copy into the Atlassian developer
 * console. Set `embedded` to show it inside the Confluence setup wizard
 * without its own card.
 */
export function OrgAtlassianOauthPanel({
  orgSlug,
  connectionId,
  embedded = false,
  product = "Confluence",
}: OrgAtlassianOauthPanelProps) {
  const queryClient = useQueryClient()
  const meta = useQuery({
    queryKey: atlassianConnectorKeys.orgAtlassianOauth(orgSlug, connectionId),
    queryFn: () => fetchOrgAtlassianOauth(orgSlug, connectionId),
  })
  const [clientId, setClientId] = useState("")
  const [clientSecret, setClientSecret] = useState("")

  const save = useMutation({
    mutationFn: () =>
      saveOrgAtlassianOauth(orgSlug, connectionId, {
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim(),
      }),
    onSuccess: async () => {
      setClientSecret("")
      await queryClient.invalidateQueries({
        queryKey: atlassianConnectorKeys.orgAtlassianOauth(
          orgSlug,
          connectionId,
        ),
      })
    },
  })

  if (meta.data?.oauthAppSaved) {
    return (
      <AtlassianOauthAppSavedSection
        embedded={embedded}
        orgSlug={orgSlug}
        connectionId={connectionId}
        savedClientId={meta.data.atlassianOAuthClientId ?? ""}
      />
    )
  }

  const help = (
    <AtlassianThreeLoSetupGuide
      product={product}
      oauthCallbackUrl={displayOAuthCallbackUrl(meta.data?.oauthCallbackUrl)}
    />
  )

  return (
    <div
      className={
        embedded
          ? "space-y-related"
          : "max-w-lg space-y-related rounded-md border border-border p-4"
      }
    >
      {embedded ? (
        help
      ) : (
        // The heading and its steps have the pair space.
        <div className="flex flex-col gap-pair">
          <h3 className="type-label text-foreground">Atlassian OAuth (3LO)</h3>
          <div className="space-y-related">{help}</div>
        </div>
      )}
      <TextField
        label="Client ID"
        value={clientId}
        onChange={(v) => {
          setClientId(v)
        }}
        autoComplete="off"
      />
      <TextField
        label="Client secret"
        value={clientSecret}
        onChange={(v) => {
          setClientSecret(v)
        }}
        type="password"
        autoComplete="off"
      />
      <Button
        variant="primary"
        className="rounded-md"
        isPending={save.isPending}
        isDisabled={meta.isPending || !clientId.trim() || !clientSecret.trim()}
        onPress={() => {
          void save.mutateAsync()
        }}
      >
        Save OAuth app
      </Button>
      {save.error ? (
        <p className="type-body text-destructive">{save.error.message}</p>
      ) : null}
    </div>
  )
}
