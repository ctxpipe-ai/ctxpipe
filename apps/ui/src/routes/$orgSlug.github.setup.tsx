import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  createFileRoute,
  Navigate,
  useLocation,
  useNavigate,
} from "@tanstack/react-router"
import { type ReactNode, useMemo } from "react"

import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { SkeletonRow, useSkeletonHold } from "@/components/ui/Skeleton"
import {
  fetchGithubSetupLinkState,
  githubConnectorKeys,
} from "@/features/connectors/queries/github-connector"
import { orgConnectionsKeys } from "@/features/connectors/queries/org-connections"
import { GithubWorkspaceDestinationFromApi } from "@/features/workspaces/GithubWorkspaceDestination"
import { useSession } from "@/lib/auth-client"

function returnToFromSearch(search: unknown): "connectors" | undefined {
  if (search && typeof search === "object" && "returnTo" in search) {
    const r = (search as { returnTo?: unknown }).returnTo
    if (r === "connectors") return "connectors"
  }
  return undefined
}

export const Route = createFileRoute("/$orgSlug/github/setup")({
  component: GitHubSetupPage,
})

function GitHubSetupPage() {
  const { orgSlug } = Route.useParams()
  return <GitHubSetupPageContent orgSlug={orgSlug} />
}

/** Exported for Storybook: the same page as `/$orgSlug/github/setup`. */
export function GitHubSetupPageContent({ orgSlug }: { orgSlug: string }) {
  const { data: session, isPending: sessionPending } = useSession()
  const location = useLocation()
  const returnTo = useMemo(
    () => returnToFromSearch(location.search),
    [location.search],
  )
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const redirect = `/${orgSlug}/github/setup${
    returnTo ? `?returnTo=${returnTo}` : ""
  }`

  const goBack = () => {
    if (returnTo === "connectors") {
      void queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
    }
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

  const goCreate = () => {
    void navigate({
      to: "/$orgSlug/workspaces/new",
      params: { orgSlug },
    })
  }

  const installationQuery = useQuery({
    queryKey: [...githubConnectorKeys.installation(orgSlug), "setup-link"],
    queryFn: () => fetchGithubSetupLinkState(orgSlug),
    enabled: !!session,
  })
  const installationLinked = installationQuery.data === "linked"

  const loading = useSkeletonHold(
    sessionPending || (!!session && installationQuery.isPending),
  )

  if (loading) {
    return (
      <main className="mx-auto box-border w-full max-w-2xl p-8 text-zinc-100">
        <div aria-busy>
          <span className="sr-only">Checking GitHub connection</span>
          <SkeletonRow size="catalog" lines={2} />
          <SkeletonRow size="catalog" lines={2} />
        </div>
        <div className="mt-6">
          <Button variant="quiet" flush="start" onPress={goBack}>
            Close wizard
          </Button>
        </div>
      </main>
    )
  }
  if (!session) {
    return (
      <Navigate to="/.auth/sign-in" search={{ redirectTo: redirect }} replace />
    )
  }

  if (installationQuery.isError) {
    return (
      <FinishConnectingFrame>
        <InlineAlert
          variant="error"
          title="Could not check GitHub"
          actions={
            <Button
              variant="outline"
              className="rounded-md"
              onPress={() => void installationQuery.refetch()}
            >
              Retry
            </Button>
          }
        >
          ctxpipe could not read the GitHub App installation of this
          organization. Try again, or close the wizard.
        </InlineAlert>
        <div className="mt-6">
          <Button variant="quiet" flush="start" onPress={goBack}>
            Close wizard
          </Button>
        </div>
      </FinishConnectingFrame>
    )
  }

  if (!installationLinked) {
    return (
      <FinishConnectingFrame>
        <p className="max-w-prose text-sm leading-relaxed text-muted-foreground">
          The GitHub App is not installed yet. Complete the install on the
          Connectors page.
        </p>
        <div className="mt-8">
          {/* The one next step: the button names where it goes. */}
          <Button variant="secondary" onPress={goBack}>
            Open Connectors
          </Button>
        </div>
      </FinishConnectingFrame>
    )
  }

  return (
    <main className="mx-auto box-border w-full max-w-2xl p-8 text-zinc-100">
      <GithubWorkspaceDestinationFromApi
        orgSlug={orgSlug}
        onCreateWorkspace={goCreate}
        onSelectWorkspace={(workspace) => {
          void navigate({
            to: "/$orgSlug/ws/$workspaceSlug",
            params: { orgSlug, workspaceSlug: workspace.slug },
            search: { pane: "settings" },
          })
        }}
        onClose={goBack}
      />
    </main>
  )
}

/** The page frame and title of the states before the user picks a Workspace. */
function FinishConnectingFrame(props: { children: ReactNode }) {
  return (
    <main className="mx-auto box-border w-full max-w-2xl p-8 text-zinc-100">
      <h1 className="mb-3 text-xl font-medium tracking-tight text-foreground">
        Finish connecting GitHub
      </h1>
      {props.children}
    </main>
  )
}
