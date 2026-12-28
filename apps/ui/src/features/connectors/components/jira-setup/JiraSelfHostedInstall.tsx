import { useMutation } from "@tanstack/react-query"
import { type FormEvent, useState } from "react"

import { Button } from "@/components/ui/Button"
import { ExternalLink } from "@/components/ui/ExternalLink"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { InlineLoader } from "@/components/ui/InlineLoader"
import { TextField } from "@/components/ui/TextField"

import { provisionJiraApp } from "../../queries/jira-connector"
import type { JiraInstallStepProps } from "./JiraInstallStep"

/**
 * The form for a deployment with no install URL: ctxpipe registers a Forge app
 * with the API token of the admin, and installs it on the site.
 */
export function JiraSelfHostedInstall({
  orgSlug,
  connectionId,
  status,
  onInstallStarted,
}: JiraInstallStepProps) {
  const [siteHost, setSiteHost] = useState(status.siteHost ?? "")
  const [email, setEmail] = useState("")
  const [token, setToken] = useState("")
  const provision = useMutation({
    mutationFn: () =>
      provisionJiraApp(orgSlug, {
        connectionId,
        siteHost: siteHost.trim(),
        forgeOperatorEmail: email.trim(),
        forgeApiToken: token.trim(),
      }),
    onSuccess: () => {
      setToken("")
      onInstallStarted()
    },
  })
  const complete = Boolean(siteHost.trim() && email.trim() && token.trim())
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (complete && !provision.isPending) provision.mutate()
  }

  if (status.provisionStatus === "running")
    return (
      <div className="space-y-pair">
        <InlineLoader label="Installing the Jira app" />
        <p className="type-body text-muted-foreground">
          ctxpipe registers the app and installs it on your site. This can take
          a few minutes. You can keep this dialog open.
        </p>
      </div>
    )
  const error =
    provision.error?.message ??
    (status.provisionStatus === "failed"
      ? (status.provisionMessage ?? "The app setup failed.")
      : null)
  return (
    <form className="space-y-related" onSubmit={submit}>
      <TextField
        label="Jira site"
        description="The host of your Jira Cloud site, for example example.atlassian.net."
        value={siteHost}
        onChange={setSiteHost}
        autoComplete="off"
      />
      <TextField
        label="Atlassian account email"
        description="The email of the Atlassian account that you linked. The same account creates the API token."
        type="email"
        value={email}
        onChange={setEmail}
        autoComplete="email"
      />
      <TextField
        label="Forge API token"
        description={
          <>
            In{" "}
            <ExternalLink href="https://id.atlassian.com/manage-profile/security/api-tokens">
              Atlassian API tokens
            </ExternalLink>
            , create an API token with scopes for the Forge app, and select all
            its scopes.
          </>
        }
        type="password"
        value={token}
        onChange={setToken}
        autoComplete="off"
      />
      {error ? <InlineAlert variant="error">{error}</InlineAlert> : null}
      <Button
        type="submit"
        variant="primary"
        className="rounded-md"
        isDisabled={!complete}
        isPending={provision.isPending}
      >
        Install Jira app
      </Button>
    </form>
  )
}
