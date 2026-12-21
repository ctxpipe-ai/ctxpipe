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
import {
  SkeletonReveal,
  SkeletonRow,
  useSkeletonHold,
} from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { githubSetupLinkOptions } from "@/features/connectors/queries/github-connector"
import { orgConnectionsKeys } from "@/features/connectors/queries/org-connections"
import { GithubWorkspaceDestinationFromApi } from "@/features/workspaces/GithubWorkspaceDestination"
import { useSession } from "@/lib/auth-client"

const pageClassName = "mx-auto w-full max-w-2xl px-4 py-8 sm:px-6 sm:py-16"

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

  const openConnectors = () => {
    void queryClient.invalidateQueries({
      queryKey: orgConnectionsKeys.list(orgSlug),
    })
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
    ...githubSetupLinkOptions(orgSlug),
    enabled: !!session,
  })
  const installationLinked = installationQuery.data === "linked"

  const loading = useSkeletonHold(
    sessionPending || (!!session && installationQuery.isPending),
  )

  if (loading) {
    return (
      <div className={pageClassName}>
        <div aria-busy>
          <SkeletonReveal className="mb-related">
            <TitleBlock size="page" title="Checking GitHub connection" />
          </SkeletonReveal>
          <SkeletonRow size="catalog" lines={2} />
          <SkeletonRow size="catalog" lines={2} />
        </div>
        <div className="mt-group">
          <Button variant="quiet" edge="start" onPress={openConnectors}>
            Exit to Connectors
          </Button>
        </div>
      </div>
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
              variant="quiet"
              edge="start"
              onPress={() => void installationQuery.refetch()}
            >
              Retry
            </Button>
          }
        >
          ctxpipe could not read the GitHub App installation of this
          organization. Try again, or check the app on the Connectors page.
        </InlineAlert>
        <div>
          <Button variant="quiet" edge="start" onPress={openConnectors}>
            Exit to Connectors
          </Button>
        </div>
      </FinishConnectingFrame>
    )
  }

  if (!installationLinked) {
    return (
      <FinishConnectingFrame>
        <p className="max-w-prose type-body text-muted-foreground">
          The GitHub App is not installed yet. Complete the install on the
          Connectors page.
        </p>
        <div>
          {/* The one next step: the button names where it goes. */}
          <Button variant="secondary" onPress={openConnectors}>
            Open Connectors
          </Button>
        </div>
      </FinishConnectingFrame>
    )
  }

  return (
    <div className={pageClassName}>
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
        onOpenConnectors={openConnectors}
      />
    </div>
  )
}

/** The page frame and title of the states before the user picks a Workspace. */
function FinishConnectingFrame(props: { children: ReactNode }) {
  return (
    <div className={pageClassName}>
      <div className="space-y-related">
        <TitleBlock size="page" title="Finish connecting GitHub" />
        {props.children}
      </div>
    </div>
  )
}
