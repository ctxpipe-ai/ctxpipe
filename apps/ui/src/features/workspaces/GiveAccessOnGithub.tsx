import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { githubInstallationOptions } from "@/features/connectors/queries/github-connector"
import {
  GITHUB_SETUP_RESULT_KEY,
  GITHUB_SETUP_RESULT_MESSAGE,
  type GithubAccessTarget,
  handleGithubSetupPopupResult,
  openGithubInstallPopup,
  useWatchPopupClose,
} from "@/lib/popup"

/**
 * Opens the page on GitHub where an owner of the account gives the App access
 * to more repositories. When the user comes back, ctxpipe checks the access
 * again. After a new install of the App, the connection takes the new
 * installation first.
 */
export function GiveAccessOnGithub(props: {
  orgSlug: string
  workspaceSlug: string
  /** The GitHub connection that lost the access. */
  connectionId: string | null
  checking: boolean
  variant: "primary" | "secondary"
  onReturn: () => void
}) {
  const { orgSlug, variant } = props
  const queryClient = useQueryClient()
  const watchPopupClose = useWatchPopupClose()
  const installation = useQuery(
    githubInstallationOptions(orgSlug, props.connectionId ?? undefined),
  )
  const comeBack = useMutation({
    mutationFn: (target: GithubAccessTarget) =>
      handleGithubSetupPopupResult(orgSlug, queryClient, target),
    onSuccess: ({ status, message }) => {
      // This page goes to GitHub, where the user confirms the new install.
      if (status === "redirected") return
      if (status === "registration_failed")
        toast.error(
          message ??
            "Could not connect the new GitHub installation. Try again.",
        )
      props.onReturn()
    },
  })
  const navigate = useNavigate()
  const { installUrl, id, installationId } = installation.data ?? {}
  // The App is not known here: Connectors shows the GitHub connection.
  if (!(installUrl && id) && !installation.isPending)
    return (
      <Button
        variant={variant}
        size="sm"
        onPress={() =>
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
        }
      >
        Open Connectors
      </Button>
    )
  return (
    <Button
      variant={variant}
      size="sm"
      isPending={installation.isPending || comeBack.isPending || props.checking}
      onPress={() => {
        if (!installUrl || !id) return
        const target = {
          orgSlug,
          workspaceSlug: props.workspaceSlug,
          connectionId: id,
          installationId: installationId ?? null,
        }
        const popup = openGithubInstallPopup(orgSlug, installUrl, target)
        if (!popup) return
        watchPopupClose(popup, () => comeBack.mutate(target), {
          resultKey: GITHUB_SETUP_RESULT_KEY,
          messageType: GITHUB_SETUP_RESULT_MESSAGE,
        })
      }}
    >
      Give access on GitHub
    </Button>
  )
}
