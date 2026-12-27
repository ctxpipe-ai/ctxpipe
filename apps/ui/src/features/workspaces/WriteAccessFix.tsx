import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { githubInstallationOptions } from "@/features/connectors/queries/github-connector"
import { githubWebUrl } from "@/features/repositories/github-web-url"
import {
  clearGithubPopupFlow,
  GITHUB_SETUP_RESULT_KEY,
  GITHUB_SETUP_RESULT_MESSAGE,
  openGithubInstallPopup,
  useWatchPopupClose,
} from "@/lib/popup"

import { checkWorkspaceWriteAccess, workspaceKeys } from "./queries"
import type { Workspace } from "./types"

/**
 * The button that ends the state that blocks writes: each cause that a user
 * can fix has its own. It shows nothing when no step of a user helps.
 */
export function WriteAccessFix(props: {
  orgSlug: string
  workspace: Workspace
  /** The write-access check runs for too long, so offer a new one. */
  stalled?: boolean
  /** Runs when the user starts a new check. */
  onCheck?: () => void
  /** Opens the repository picker. Without it, the button opens the settings. */
  onSelectRepository?: () => void
}) {
  const { orgSlug, workspace } = props
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const check = useMutation({
    mutationFn: () => checkWorkspaceWriteAccess(orgSlug, workspace.slug),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: workspaceKeys.list(orgSlug),
      })
      void queryClient.invalidateQueries({
        queryKey: workspaceKeys.detail(orgSlug, workspace.slug),
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const checkAgain = () => {
    props.onCheck?.()
    check.mutate()
  }

  switch (props.stalled ? "check_again" : workspace.writeAccessFix) {
    case "github_access":
      return (
        <GiveAccessOnGithub
          orgSlug={orgSlug}
          connectionId={workspace.githubConnectionId}
          checking={check.isPending}
          onReturn={checkAgain}
        />
      )
    case "check_again":
      return (
        <Button
          variant="secondary"
          size="sm"
          isPending={check.isPending}
          onPress={checkAgain}
        >
          Check again
        </Button>
      )
    case "select_repository":
      return (
        <Button
          variant="secondary"
          size="sm"
          onPress={
            props.onSelectRepository ??
            (() =>
              void navigate({
                to: "/$orgSlug/ws/$workspaceSlug",
                params: { orgSlug, workspaceSlug: workspace.slug },
                search: { pane: "settings" },
              }))
          }
        >
          Select the repository again
        </Button>
      )
    case "format_file": {
      const href = formatFileUrl(workspace)
      return href ? (
        <Button
          variant="secondary"
          size="sm"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
        >
          Open the file on GitHub
        </Button>
      ) : null
    }
    default:
      return null
  }
}

/** The page of `.ctxpipe/workspace.yaml` on GitHub. */
export function formatFileUrl(
  workspace: Pick<
    Workspace,
    "workspaceRepositoryUrl" | "defaultBranch" | "rootPath"
  >,
): string | null {
  const repository = githubWebUrl(workspace.workspaceRepositoryUrl)
  if (!repository) return null
  const path = [
    ...(workspace.defaultBranch ?? "HEAD").split("/"),
    ...workspace.rootPath.split("/").filter(Boolean),
    ".ctxpipe",
    "workspace.yaml",
  ]
  return `${repository}/blob/${path.map(encodeURIComponent).join("/")}`
}

/**
 * Opens the page on GitHub where an owner of the account gives the App access
 * to more repositories. The installation stays the same, so nothing registers
 * here: when the user comes back, ctxpipe only checks the access again.
 */
function GiveAccessOnGithub(props: {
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
