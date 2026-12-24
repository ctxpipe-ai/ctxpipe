import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"

import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { TechnicalDetail } from "@/components/ui/TechnicalDetail"
import { TitleBlock } from "@/components/ui/TitleBlock"

import { workspaceHydrateView } from "./projection"
import { retryPrepareWorkspace, workspaceKeys } from "./queries"
import type { Workspace } from "./types"

/** Starts a failed prepare of the Workspace again, then reads it again. */
export function useRetryPrepare(orgSlug: string, workspaceSlug: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => retryPrepareWorkspace(orgSlug, workspaceSlug),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: workspaceKeys.detail(orgSlug, workspaceSlug),
      })
      void queryClient.invalidateQueries({
        queryKey: workspaceKeys.list(orgSlug),
      })
    },
  })
}

/**
 * Why the prepare failed. The no-access reason is ctxpipe copy with its fix
 * in Connectors. Any other reason is raw server text: `sentence` says what to
 * do, and the reason sits below it in a mono block without secrets.
 */
export function HydrateFailureReason(props: {
  orgSlug: string
  hydrateError: string | null | undefined
  sentence: string
  tone: "error" | "muted"
}) {
  const { orgSlug, hydrateError } = props
  if (hydrateError?.startsWith("ctxpipe has no access to this repository.")) {
    return (
      <p className="type-body">
        {hydrateError}{" "}
        <Link
          to="/$orgSlug/connectors"
          params={{ orgSlug }}
          search={{
            error: undefined,
            error_description: undefined,
            pendingAccountClaim: undefined,
            notionConnectionId: undefined,
          }}
          className="text-teal-500 underline-offset-2 hover:underline"
        >
          Open Connectors
        </Link>
      </p>
    )
  }
  return (
    <>
      <p className="type-body">{props.sentence}</p>
      {hydrateError ? (
        <TechnicalDetail tone={props.tone} className="mt-pair">
          {hydrateError}
        </TechnicalDetail>
      ) : null}
    </>
  )
}

/**
 * Tells that ctxpipe could not prepare the Workspace, and why. The user can
 * try again, or change the repository in settings.
 */
export function WorkspaceHydrateFailedBody(props: {
  orgSlug: string
  workspace: Workspace
}) {
  const { orgSlug, workspace } = props
  const retryMutation = useRetryPrepare(orgSlug, workspace.slug)

  return (
    <div className="flex w-full max-w-md flex-col gap-related">
      <TitleBlock
        size="page"
        title="Prepare failed"
        description="Chat and the graph open when ctxpipe can read this repository. Change the Workspace repository in settings, or try again."
      />
      <div>
        <InlineAlert
          variant="error"
          title="Could not prepare the Workspace"
          actions={
            <Button
              variant="primary"
              isPending={retryMutation.isPending}
              onPress={() => retryMutation.mutate()}
            >
              Try again
            </Button>
          }
        >
          <HydrateFailureReason
            orgSlug={orgSlug}
            hydrateError={workspace.hydrateError}
            sentence="ctxpipe could not read this repository."
            tone="error"
          />
        </InlineAlert>
      </div>
    </div>
  )
}

/**
 * The Workspace page while ctxpipe prepares a new Workspace: the steps of the
 * preparation, with the current step marked. Chat and the graph open when it
 * is done. When the preparation failed, it shows `WorkspaceHydrateFailedBody`.
 * Use `WorkspaceHydrateFailedBody` directly inside the Workspace chrome.
 */
export function WorkspaceHydrateProgress(props: {
  orgSlug: string
  workspace: Workspace
}) {
  const { orgSlug, workspace } = props
  const view = workspaceHydrateView(workspace)
  const retryMutation = useRetryPrepare(orgSlug, workspace.slug)
  const currentStage = view === "waiting_for_tip" ? 0 : 1

  if (view === "failed") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-8 py-12">
        <WorkspaceHydrateFailedBody orgSlug={orgSlug} workspace={workspace} />
      </div>
    )
  }

  return (
    <main className="flex min-h-0 flex-1 items-center justify-center px-6 py-16">
      <div className="flex max-w-md flex-col gap-related">
        <TitleBlock
          size="page"
          title={`Preparing ${workspace.displayName}`}
          description="ctxpipe reads the knowledge in this repository. Chat and the graph open when it is done."
        />
        <ol className="flex flex-col gap-related">
          {["Fetching repository", "Reading knowledge"].map((label, index) => (
            <li
              key={label}
              aria-current={index === currentStage ? "step" : undefined}
              className={
                index === currentStage
                  ? "flex items-center gap-2 text-foreground"
                  : "flex text-muted-foreground"
              }
            >
              <span className="type-body">{label}</span>
              {index === currentStage ? (
                <span className="ctx-indexing-dot" aria-hidden />
              ) : null}
            </li>
          ))}
        </ol>
        {view === "waiting_for_tip" ? (
          <div className="flex flex-col items-start gap-related">
            <p className="type-body text-muted-foreground">
              The latest commit of this repository is not known yet. Select Try
              again to check the repository.
            </p>
            <Button
              variant="primary"
              isPending={retryMutation.isPending}
              onPress={() => retryMutation.mutate()}
            >
              Try again
            </Button>
          </div>
        ) : null}
      </div>
    </main>
  )
}
