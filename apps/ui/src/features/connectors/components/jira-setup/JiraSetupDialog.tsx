"use client"

import HyperDX from "@hyperdx/browser"
import { IconBrandJira } from "@tabler/icons-react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { InlineLoader } from "@/components/ui/InlineLoader"
import { Modal } from "@/components/ui/Modal"
import { AddToWorkspacesStep } from "@/features/workspace-sources/AddToWorkspacesStep"
import type { OpenedPullRequest } from "@/features/workspace-sources/useAddToWorkspaces"
import { pollWhileOk, retryQuery } from "@/lib/api-result"

import {
  getConfluenceCardCurrentIndex,
  getConfluenceCardStepDefs,
  getConfluenceWizardBodyId,
} from "../../confluence-setup-model"
import {
  atlassianConnectorKeys,
  fetchOrgAtlassianOauth,
} from "../../queries/atlassian-connector"
import {
  cancelJiraSetup,
  fetchJiraConnectorStatus,
  jiraConnectorKeys,
  type JiraConnectorStatus,
} from "../../queries/jira-connector"
import { orgConnectionsKeys } from "../../queries/org-connections"
import { LinkAtlassianStep } from "../confluence-setup/steps/LinkAtlassianStep"
import { RegisterAtlassianOauthStep } from "../confluence-setup/steps/RegisterAtlassianOauthStep"
import { WaitForInstallStep } from "../confluence-setup/steps/WaitForInstallStep"
import { ConnectorSetupFrame } from "../ConnectorSetupFrame"
import { ConnectorSetupStepper } from "../ConnectorSetupStepper"
import { JiraInstallStep } from "./JiraInstallStep"

const POLL_MS = 3_000

type JiraSetupDialogProps = {
  orgSlug: string
  connectionId?: string
  isOpen: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * True while the setup waits for Atlassian. A failed or a running app setup
 * stays on the install step, which shows the form or the progress.
 */
function waitsForInstall(
  status: JiraConnectorStatus | undefined,
  started: boolean,
): boolean {
  if (!status || status.status === "installed") return false
  if (status.provisionStatus === "succeeded")
    return started || status.status === "pending"
  return started && status.provisionStatus === "idle"
}

/**
 * Sets up Jira: link an Atlassian account, install the Jira app on a site, then
 * add Jira to Workspaces (ADR-083). It opens at the first step that is not
 * done. A connection that needs a reconnect opens at the install.
 */
export function JiraSetupDialog({
  orgSlug,
  connectionId = "",
  isOpen,
  onOpenChange,
}: JiraSetupDialogProps) {
  const queryClient = useQueryClient()
  const [installStarted, setInstallStarted] = useState(false)
  const [pullRequests, setPullRequests] = useState<OpenedPullRequest[]>([])
  const workspacesDone = pullRequests.length > 0
  const enabled = isOpen && Boolean(connectionId)

  const statusKey = jiraConnectorKeys.status(orgSlug, connectionId)
  const statusQuery = useQuery({
    queryKey: statusKey,
    queryFn: async () => {
      const previous = queryClient.getQueryData<JiraConnectorStatus>(statusKey)
      const next = await fetchJiraConnectorStatus(orgSlug, connectionId)
      if (previous?.status === "pending" && next.status === "installed")
        HyperDX.addAction("connector_connect", { connector: "jira" })
      return next
    },
    enabled,
    staleTime: 0,
    retry: retryQuery,
    refetchOnWindowFocus: "always",
    refetchIntervalInBackground: true,
    refetchInterval: (query) =>
      query.state.data?.provisionStatus === "running" ||
      waitsForInstall(query.state.data, installStarted)
        ? pollWhileOk(POLL_MS)(query)
        : false,
  })
  const oauthQuery = useQuery({
    queryKey: atlassianConnectorKeys.orgAtlassianOauth(orgSlug, connectionId),
    queryFn: () => fetchOrgAtlassianOauth(orgSlug, connectionId),
    enabled,
    retry: retryQuery,
  })
  const status = statusQuery.data
  const oauth = oauthQuery.data
  const failed = statusQuery.isError || oauthQuery.isError

  const cancel = useMutation({
    mutationFn: () => cancelJiraSetup(orgSlug, connectionId),
    onSettled: () =>
      queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      }),
  })
  // The server deletes an empty draft, and keeps one with progress.
  const close = () => {
    if (connectionId && status?.status === "pending") cancel.mutate()
    onOpenChange(false)
  }

  const setup = status && {
    isInstalled: status.status === "installed",
    isLinked: status.isLinked,
  }
  const steps = getConfluenceCardStepDefs(oauth)
  const step =
    setup &&
    getConfluenceWizardBodyId(
      setup,
      {
        waitForInstall: waitsForInstall(status, installStarted),
        workspacesDone,
      },
      oauth,
    )

  const body = (() => {
    if (!connectionId) return null
    if (failed)
      return (
        <div className="space-y-related">
          <InlineAlert variant="error">
            Could not load the Jira connector.
          </InlineAlert>
          <Button
            variant="secondary"
            className="rounded-md"
            onPress={() => {
              void statusQuery.refetch()
              void oauthQuery.refetch()
            }}
          >
            Retry
          </Button>
        </div>
      )
    if (!status || !oauth)
      return <InlineLoader label="Loading the Jira connector" />
    switch (step) {
      case "oauth_register":
        return (
          <RegisterAtlassianOauthStep
            orgSlug={orgSlug}
            atlassianConnectionId={connectionId}
          />
        )
      case "link":
        return (
          <LinkAtlassianStep
            orgSlug={orgSlug}
            atlassianConnectionId={connectionId}
            product="Jira"
          />
        )
      case "install":
        return (
          <JiraInstallStep
            orgSlug={orgSlug}
            connectionId={connectionId}
            status={status}
            onInstallStarted={() => {
              setInstallStarted(true)
              void statusQuery.refetch()
            }}
          />
        )
      case "wait":
        return <WaitForInstallStep product="Jira" />
      case "workspaces":
        return (
          <AddToWorkspacesStep
            orgSlug={orgSlug}
            provider="jira"
            connectionId={connectionId}
            label="Jira"
            description="the projects for each"
            items="the projects"
            onDone={setPullRequests}
          />
        )
      default:
        // The merge step is the last item of the setup steps.
        return null
    }
  })()

  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={(open) => (open ? onOpenChange(true) : close())}
      isDismissable
      className="flex max-w-[min(92vw,720px)] flex-col"
    >
      <ConnectorSetupFrame
        icon={<IconBrandJira className="size-5 text-foreground" aria-hidden />}
        title="Set up Jira connector"
        description="Connect Jira, then select the projects for each Workspace."
        onClose={close}
      >
        {setup && oauth ? (
          <ConnectorSetupStepper
            steps={steps}
            currentIndex={
              workspacesDone
                ? steps.length
                : getConfluenceCardCurrentIndex(setup, oauth)
            }
            mergeStep={workspacesDone ? { orgSlug, pullRequests } : undefined}
          />
        ) : null}
        {body}
      </ConnectorSetupFrame>
    </Modal>
  )
}
