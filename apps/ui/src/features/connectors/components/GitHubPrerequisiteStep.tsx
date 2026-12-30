"use client"

import { useNavigate } from "@tanstack/react-router"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { KEEP_GITHUB_REPOSITORIES_NOTE } from "@/features/connectors/githubConnectFlow"
import { useGithubConnectFlow } from "@/features/connectors/useGithubConnectFlow"

type GitHubPrerequisiteStepProps = {
  orgSlug: string
  sourceName: "Confluence" | "Linear" | "Notion" | "Slack" | "PagerDuty"
  onConnected?: () => void | Promise<void>
}

/**
 * A setup step that asks the person to connect GitHub before a source
 * connector can continue. ctxpipe writes the source content to a Workspace on
 * GitHub, so this connection is necessary.
 */
export function GitHubPrerequisiteStep({
  orgSlug,
  sourceName,
  onConnected,
}: GitHubPrerequisiteStepProps) {
  const navigate = useNavigate()
  const { start, isPending, isSyncing, SelfHostedWizardModal } =
    useGithubConnectFlow({
      orgSlug,
      onAlreadyInstalled: () => void onConnected?.(),
      onRegistered: () => onConnected?.(),
      onRegistrationFailed: (message) => toast.error(message),
    })

  return (
    <>
      <div className="space-y-related">
        <TitleBlock
          size="step"
          title="Connect GitHub"
          description={
            <>
              {sourceName} content is written into a Workspace on GitHub, so a
              GitHub connection is required before you can continue.{" "}
              {KEEP_GITHUB_REPOSITORIES_NOTE}
            </>
          }
        />
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="primary"
            className="rounded-md"
            isPending={isPending || isSyncing}
            onPress={() => start("connect")}
          >
            Connect GitHub
          </Button>
          <button
            type="button"
            className="text-sm text-muted-foreground underline decoration-border underline-offset-4 transition-colors hover:text-foreground"
            onClick={() => {
              void navigate({
                to: "/$orgSlug/connectors",
                params: { orgSlug },
                search: {
                  error: undefined,
                  error_description: undefined,
                  pendingAccountClaim: undefined,
                  notionConnectionId: undefined,
                },
              })
            }}
          >
            Open repositories
          </button>
        </div>
      </div>
      {SelfHostedWizardModal}
    </>
  )
}
