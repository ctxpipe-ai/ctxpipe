import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import { Fragment } from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { githubWebUrl } from "@/features/repositories/github-web-url"
import { workspaceSourceKeys } from "@/features/workspace-sources/queries"
import { workspaceUpgradeKeys } from "@/features/workspace-upgrades/queries"
import { DOCS_URL } from "@/lib/docs-url"

import { GiveAccessOnGithub } from "./GiveAccessOnGithub"
import { checkWorkspaceWriteAccess, workspaceKeys } from "./queries"
import type { Workspace } from "./types"
import { writeStatusLabel } from "./writeStatusLabel"

/**
 * Asks ctxpipe to check the access of the org on GitHub now: the write access
 * and the source repositories that it could not read. The upgrades that wait
 * for that access can change too.
 */
export function useCheckAccess(orgSlug: string, workspaceSlug: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => checkWorkspaceWriteAccess(orgSlug, workspaceSlug),
    onSuccess: () => {
      for (const queryKey of [
        workspaceKeys.list(orgSlug),
        workspaceKeys.detail(orgSlug, workspaceSlug),
        workspaceSourceKeys.list(orgSlug, workspaceSlug),
        workspaceUpgradeKeys.list(orgSlug, workspaceSlug),
      ])
        void queryClient.invalidateQueries({ queryKey })
    },
    onError: (error: Error) => toast.error(error.message),
  })
}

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
  onCheck: () => void
  /** Opens the repository picker. Without it, the button opens the settings. */
  onSelectRepository?: () => void
  /** @default "secondary" */
  variant?: "primary" | "secondary"
}) {
  const { orgSlug, workspace, variant = "secondary" } = props
  const navigate = useNavigate()
  const check = useCheckAccess(orgSlug, workspace.slug)
  const checkAgain = () => {
    props.onCheck()
    check.mutate()
  }

  switch (props.stalled ? "check_again" : workspace.writeAccessFix) {
    case "github_access":
      return (
        <GiveAccessOnGithub
          orgSlug={orgSlug}
          workspaceSlug={workspace.slug}
          connectionId={workspace.githubConnectionId}
          checking={check.isPending}
          variant={variant}
          onReturn={checkAgain}
        />
      )
    case "check_again":
      return (
        <Button
          variant={variant}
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
          variant={variant}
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
          variant={variant}
          size="sm"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
        >
          Open the file on GitHub
        </Button>
      ) : null
    }
    case "upgrade_ctxpipe":
      return (
        <Button
          variant={variant}
          size="sm"
          href={`${DOCS_URL}/docs/self-hosting/upgrades`}
          target="_blank"
          rel="noreferrer"
        >
          Open the upgrade guide
        </Button>
      )
    default:
      return null
  }
}

/** The cause that blocks writes, with what the user must know for its fix. */
export function WriteAccessReason(props: { workspace: Workspace }) {
  const { writeStatus, readOnlyReason, conversationWritable, writeAccessFix } =
    props.workspace
  const { description } = writeStatusLabel(
    writeStatus,
    readOnlyReason,
    conversationWritable,
  )
  const path = ".ctxpipe/workspace.yaml"
  return (
    <span className="block max-w-prose">
      {description.split(path).map((text, index) => (
        <Fragment key={text}>
          {index > 0 ? <code className="font-mono">{path}</code> : null}
          {text}
        </Fragment>
      ))}
      {writeAccessFix === "github_access"
        ? " Keep the repositories that are already selected on GitHub."
        : null}
      {writeAccessFix === "github_access" || writeAccessFix === "format_file"
        ? " This page updates after the fix."
        : null}
    </span>
  )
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
