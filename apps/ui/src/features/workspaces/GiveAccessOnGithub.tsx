import { useQuery } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"

import { Button } from "@/components/ui/Button"
import { githubInstallationOptions } from "@/features/connectors/queries/github-connector"
import {
  clearGithubPopupFlow,
  GITHUB_SETUP_RESULT_KEY,
  GITHUB_SETUP_RESULT_MESSAGE,
  openGithubInstallPopup,
  useWatchPopupClose,
} from "@/lib/popup"

/**
 * Opens the page on GitHub where an owner of the account gives the App access
 * to more repositories. The installation stays the same, so nothing registers
 * here: when the user comes back, ctxpipe only checks the access again.
 */
export function GiveAccessOnGithub(props: {
  orgSlug: string
  connectionId: string | null
  checking: boolean
  onReturn: () => void
}) {
  const { orgSlug } = props
  const watchPopupClose = useWatchPopupClose()
  const installation = useQuery(
    githubInstallationOptions(orgSlug, props.connectionId ?? undefined),
  )
  const navigate = useNavigate()
  const installUrl = installation.data?.installUrl
  // The App is not known here: Connectors shows the GitHub connection.
  if (!installUrl && !installation.isPending)
    return (
      <Button
        variant="secondary"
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
      variant="secondary"
      size="sm"
      isPending={installation.isPending || props.checking}
      onPress={() => {
        if (!installUrl) return
        const popup = openGithubInstallPopup(orgSlug, installUrl)
        if (!popup) return
        watchPopupClose(
          popup,
          () => {
            localStorage.removeItem(GITHUB_SETUP_RESULT_KEY)
            clearGithubPopupFlow()
            props.onReturn()
          },
          {
            resultKey: GITHUB_SETUP_RESULT_KEY,
            messageType: GITHUB_SETUP_RESULT_MESSAGE,
          },
        )
      }}
    >
      Give access on GitHub
    </Button>
  )
}
