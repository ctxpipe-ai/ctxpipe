import { useMutation, useQuery } from "@tanstack/react-query"
import { type FormEvent, useState } from "react"

import { Button } from "@/components/ui/Button"
import { ExternalLink } from "@/components/ui/ExternalLink"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { InlineLoader } from "@/components/ui/InlineLoader"
import { TextField } from "@/components/ui/TextField"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { retryQuery } from "@/lib/api-result"

import {
  atlassianConnectorKeys,
  fetchOrgCapabilities,
} from "../../queries/atlassian-connector"
import {
  type JiraConnectorStatus,
  openJiraSetup,
  provisionJiraApp,
} from "../../queries/jira-connector"

type JiraInstallStepProps = {
  orgSlug: string
  connectionId: string
  status: JiraConnectorStatus
  /** The install is open in Atlassian, or ctxpipe started it. */
  onInstallStarted: () => void
}

/**
 * The Jira setup step that installs the ctxpipe Forge app on a Jira site. With
 * an install URL, the person installs the app of the deployment. Without one
 * (self-hosted), ctxpipe registers and installs an app with the API token that
 * the admin gives.
 */
export function JiraInstallStep(props: JiraInstallStepProps) {
  const { orgSlug, connectionId, status } = props
  const capabilities = useQuery({
    queryKey: atlassianConnectorKeys.capabilities(orgSlug, connectionId),
    queryFn: () => fetchOrgCapabilities(orgSlug, connectionId),
    retry: retryQuery,
  })
  const installUrl = capabilities.data?.jiraForgeInstallUrl

  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Install the Jira app"
        description="ctxpipe reads Jira through its Forge app, which has read access only. You must be an admin of the Jira site."
      />
      {status.status === "revoked" ? (
        <InlineAlert variant="warning">
          Jira does not accept the app of this connection any more. Install it
          again on the same site.
        </InlineAlert>
      ) : null}
      {capabilities.isPending ? (
        <InlineLoader label="Loading the install options" />
      ) : capabilities.isError ? (
        <div className="space-y-related">
          <InlineAlert variant="error">
            Could not load the install options.
          </InlineAlert>
          <Button
            variant="secondary"
            className="rounded-md"
            onPress={() => void capabilities.refetch()}
          >
            Retry
          </Button>
        </div>
      ) : installUrl ? (
        <HostedInstall {...props} installUrl={installUrl} />
      ) : (
        <SelfHostedInstall {...props} />
      )}
    </div>
  )
}

function HostedInstall({
  orgSlug,
  connectionId,
  installUrl,
  onInstallStarted,
}: JiraInstallStepProps & { installUrl: string }) {
  const install = useMutation({
    mutationFn: () =>
      openJiraSetup(orgSlug, { installOpened: true, connectionId }),
    onSuccess: () => {
      window.open(installUrl, "ctxpipe-forge-install", "width=860,height=740")
      onInstallStarted()
    },
  })
  return (
    <div className="space-y-related">
      <p className="type-body text-muted-foreground">
        A new window opens. Sign in with the Atlassian account that you linked,
        then select your Jira site.
      </p>
      {install.isError ? (
        <InlineAlert variant="error">{install.error.message}</InlineAlert>
      ) : null}
      <Button
        variant="primary"
        className="rounded-md"
        isPending={install.isPending}
        onPress={() => install.mutate()}
      >
        Install Jira app
      </Button>
    </div>
  )
}

function SelfHostedInstall({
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
        <p className="text-center type-body text-muted-foreground">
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
