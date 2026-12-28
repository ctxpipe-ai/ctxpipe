import { useMutation, useQuery } from "@tanstack/react-query"

import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { InlineLoader } from "@/components/ui/InlineLoader"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { retryQuery } from "@/lib/api-result"

import {
  atlassianConnectorKeys,
  fetchOrgCapabilities,
} from "../../queries/atlassian-connector"
import {
  type JiraConnectorStatus,
  openJiraSetup,
} from "../../queries/jira-connector"
import { SetupLoadError } from "../SetupLoadError"
import { JiraSelfHostedInstall } from "./JiraSelfHostedInstall"

export type JiraInstallStepProps = {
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
        <SetupLoadError
          message="Could not load the install options."
          onRetry={() => void capabilities.refetch()}
        />
      ) : installUrl ? (
        <HostedInstall {...props} installUrl={installUrl} />
      ) : (
        <JiraSelfHostedInstall {...props} />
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
    mutationFn: () => openJiraSetup(orgSlug, connectionId),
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
