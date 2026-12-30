import { useMutation, useQuery } from "@tanstack/react-query"
import { createFileRoute, Navigate, useNavigate } from "@tanstack/react-router"
import { parseError } from "evlog"
import { type ReactNode, useEffect, useMemo, useState } from "react"

import { AppShell } from "@/components/AppShell"
import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { PageBodySkeleton } from "@/components/ui/Skeleton"
import { SpinnerLine } from "@/components/ui/spinner"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { GithubOwnAppNotice } from "@/features/connectors/components/GithubOwnAppNotice"
import { resolveGithubSetupOrganization } from "@/features/connectors/githubConnectFlow"
import { checkWorkspaceWriteAccess } from "@/features/workspaces/queries"
import { client, userClient } from "@/lib/api"
import { ApiError, readApiJson } from "@/lib/api-result"
import { useListOrganizations } from "@/lib/auth-client"
import {
  consumeGithubSetupOrgHint,
  consumeGithubSetupReturn,
  GITHUB_DRAFT_CONNECTION_KEY,
  GITHUB_POPUP_NAME,
  GITHUB_SETUP_RESULT_KEY,
  GITHUB_SETUP_RESULT_MESSAGE,
  type GithubAccessTarget,
  getActiveGithubPopupFlowState,
  githubAuthorizeUrlOf,
} from "@/lib/popup"
import { useGetAuthConfig } from "@/lib/useGetAuthConfig"

export const Route = createFileRoute("/.github/setup")({
  ssr: false,
  component: DotGitHubSetupPage,
  validateSearch: (search: Record<string, unknown>) => ({
    installation_id:
      typeof search.installation_id === "number"
        ? search.installation_id
        : typeof search.installation_id === "string"
          ? Number(search.installation_id) || undefined
          : undefined,
    orgSlug: typeof search.orgSlug === "string" ? search.orgSlug : undefined,
    setup_action:
      typeof search.setup_action === "string" ? search.setup_action : undefined,
    connectionId:
      typeof search.connectionId === "string" ? search.connectionId : undefined,
    state: typeof search.state === "string" ? search.state : undefined,
  }),
})

type ConnectGithubViewProps = {
  installationId: number
  selectedOrganizationSlug: string
  connectionId?: string
  /** The Workspace that the user comes back to after GitHub asks to authorize. */
  workspaceSlug?: string
  /** Replaces the GitHub setup page of the organization as the next page. */
  onRegistered?: () => void
}

function MissingInstallationIdView() {
  return (
    <AppShell>
      <GithubSetupMain>
        <TitleBlock
          size="page"
          title="GitHub setup issue"
          description={
            <span className="text-red-400">
              Missing installation_id. Please complete the GitHub App
              installation from GitHub.
            </span>
          }
        />
      </GithubSetupMain>
    </AppShell>
  )
}

function MissingPreferredOrgView() {
  return (
    <AppShell>
      <GithubSetupMain>
        <TitleBlock
          size="page"
          title="Select organization first"
          description={
            <span className="text-red-400">
              Missing preferred organization. Please select an organization in
              the app (left sidebar) and try again.
            </span>
          }
        />
      </GithubSetupMain>
    </AppShell>
  )
}

/**
 * `window.opener` is unreliable after cross-origin redirects (Safari/Chrome
 * strip it when navigating github.com → app.ctxpipe.ai). `window.name`
 * survives cross-origin navigations, so we check both.
 */
function isPopupWindow() {
  if (typeof window === "undefined") return false
  return !!window.opener || window.name === GITHUB_POPUP_NAME
}

/**
 * When running inside a popup, we can't make authenticated API calls (the
 * session cookie is often missing after a cross-origin redirect through
 * github.com). Instead, relay the installation_id back to the opener via
 * localStorage and close immediately. The opener reads the value, makes the
 * API call, and cleans up.
 */
function RelayAndClose({
  installationId,
  popupFlowNonce,
}: {
  installationId: number
  popupFlowNonce?: string
}) {
  useEffect(() => {
    let connectionId: string | null = null
    try {
      connectionId = localStorage.getItem(GITHUB_DRAFT_CONNECTION_KEY)
    } catch {
      // localStorage might be unavailable; the opener can still receive the
      // result through postMessage.
    }
    const result = {
      installationId,
      ...(connectionId ? { connectionId } : {}),
      ...(popupFlowNonce ? { popupFlowNonce } : {}),
    }
    try {
      localStorage.setItem(GITHUB_SETUP_RESULT_KEY, JSON.stringify(result))
    } catch {
      // localStorage might be unavailable; the opener will fall back to
      // re-querying without an explicit installation_id.
    }
    try {
      window.opener?.postMessage(
        { type: GITHUB_SETUP_RESULT_MESSAGE, result },
        "*",
      )
    } catch {
      // The opener may be unavailable after a cross-origin redirect.
    }
    window.close()
  }, [installationId, popupFlowNonce])
  return null
}

/** The page column of the GitHub setup states. */
function GithubSetupMain(props: { children: ReactNode }) {
  return (
    <main className="mx-auto box-border w-full max-w-2xl p-8 text-zinc-100">
      {props.children}
    </main>
  )
}

function CloseOnly() {
  useEffect(() => {
    window.close()
  }, [])
  return null
}

/**
 * Completes a GitHub App install: it records the installation for the selected organization and then opens the GitHub setup page of that organization.
 * It is exported so that the stories can render each state.
 */
export function ConnectGithubView({
  installationId,
  selectedOrganizationSlug,
  connectionId,
  workspaceSlug,
  onRegistered,
}: ConnectGithubViewProps) {
  const navigate = useNavigate()

  const { data: authConfig, isPending: authConfigPending } = useGetAuthConfig()
  const { mutate, error, isIdle } = useMutation({
    scope: { id: `installation-${installationId}` },
    mutationFn: async (orgSlug: string) => {
      const res = await client[":orgSlug"].api.v1.github.installation.$post({
        param: { orgSlug },
        json: {
          installationId,
          ...(connectionId ? { connectionId } : {}),
          ...(workspaceSlug ? { workspaceSlug } : {}),
        },
      })
      await readApiJson(res, {
        message: "Failed to register GitHub installation",
      })
      return orgSlug
    },
    onSuccess: (orgSlug) => {
      try {
        localStorage.removeItem(GITHUB_DRAFT_CONNECTION_KEY)
      } catch {
        // ignore
      }
      if (onRegistered) {
        onRegistered()
        return
      }
      navigate({
        to: "/$orgSlug/github/setup",
        params: { orgSlug },
      })
    },
  })

  useEffect(() => {
    if (!isIdle) return

    mutate(selectedOrganizationSlug)
  }, [mutate, selectedOrganizationSlug, isIdle])

  const parsedErrorWhy =
    error instanceof ApiError ? error.body.why : parseError(error)?.why

  // Someone can send this address to the user, so the user confirms the org
  // before GitHub, which can skip its own consent screen.
  const authorizeUrl = githubAuthorizeUrlOf(
    error,
    authConfig?.githubAuthorizeUrl,
  )
  if (authorizeUrl) {
    return (
      <AppShell>
        <GithubSetupMain>
          <TitleBlock
            size="page"
            title="Confirm your GitHub access"
            description={
              <>
                To connect this GitHub App installation to the organization{" "}
                <span className="font-medium text-foreground">
                  {selectedOrganizationSlug}
                </span>
                , authorize the ctxpipe GitHub App on GitHub. ctxpipe uses this
                one time to check that your GitHub account can access the
                installation.
              </>
            }
          />
          <div className="mt-related">
            <Button variant="primary" href={authorizeUrl}>
              Authorize on GitHub
            </Button>
          </div>
        </GithubSetupMain>
      </AppShell>
    )
  }

  if (parsedErrorWhy === "github_authorization_unavailable") {
    return (
      <AppShell>
        <GithubSetupMain>
          <GithubOwnAppNotice orgSlug={selectedOrganizationSlug} />
        </GithubSetupMain>
      </AppShell>
    )
  }

  return (
    <AppShell>
      <GithubSetupMain>
        <TitleBlock
          size="page"
          title="Link GitHub installation"
          description={
            error && !authConfigPending
              ? undefined
              : "Connecting your GitHub App installation to your preferred organization…"
          }
        />
        {error && !authConfigPending ? (
          <div className="mt-section">
            <InlineAlert
              variant="error"
              title="Could not link the GitHub installation"
              actions={
                <Button
                  variant="outline"
                  className="rounded-md"
                  onPress={() =>
                    void navigate({
                      to: "/$orgSlug/connectors",
                      params: { orgSlug: selectedOrganizationSlug },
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
              }
            >
              {error.message}
            </InlineAlert>
          </div>
        ) : (
          <SpinnerLine className="mt-section max-w-md">
            Registering installation…
          </SpinnerLine>
        )}
      </GithubSetupMain>
    </AppShell>
  )
}

/**
 * Brings the user back to the Workspace whose access they changed on GitHub,
 * and checks the access. Only a page whose popup the browser blocked comes
 * here. A new install of the App registers first.
 * It is exported so that the stories can render it.
 */
export function WorkspaceReturnView(props: {
  target: GithubAccessTarget
  installationId?: number
}) {
  const { target, installationId } = props
  const navigate = useNavigate()
  const [registered, setRegistered] = useState(
    installationId === undefined || installationId === target.installationId,
  )
  const { mutate, isIdle } = useMutation({
    mutationFn: () =>
      checkWorkspaceWriteAccess(target.orgSlug, target.workspaceSlug),
    // The Workspace shows its state, also when the check did not start.
    onSettled: () =>
      navigate({
        to: "/$orgSlug/ws/$workspaceSlug",
        params: {
          orgSlug: target.orgSlug,
          workspaceSlug: target.workspaceSlug,
        },
        search: { pane: "settings" },
        replace: true,
      }),
  })
  useEffect(() => {
    if (registered && isIdle) mutate()
  }, [registered, isIdle, mutate])

  if (!registered && installationId !== undefined)
    return (
      <ConnectGithubView
        installationId={installationId}
        selectedOrganizationSlug={target.orgSlug}
        connectionId={target.connectionId}
        workspaceSlug={target.workspaceSlug}
        onRegistered={() => setRegistered(true)}
      />
    )
  return (
    <AppShell>
      <GithubSetupMain>
        <SpinnerLine>Checking write access…</SpinnerLine>
      </GithubSetupMain>
    </AppShell>
  )
}

function DotGitHubSetupPage() {
  const search = Route.useSearch()
  const popupFlow = useMemo(() => getActiveGithubPopupFlowState(), [])
  const callbackPopupNonce = search.state ?? popupFlow?.nonce

  // Only a real popup. A leftover `state` query is not enough — GitHub also
  // sends `state` on full-page Setup URL returns.
  if (popupFlow || isPopupWindow()) {
    if (search.installation_id) {
      return (
        <RelayAndClose
          installationId={search.installation_id}
          popupFlowNonce={callbackPopupNonce}
        />
      )
    }
    return <CloseOnly />
  }

  return <FullPageSetup />
}

/** GitHub came back to the page itself, not to a popup. */
function FullPageSetup() {
  const search = Route.useSearch()
  const target = useMemo(() => consumeGithubSetupReturn(), [])
  return target ? (
    <WorkspaceReturnView
      target={target}
      installationId={search.installation_id}
    />
  ) : (
    <DirectSetupPage />
  )
}

function DirectSetupPage() {
  const { data: organizations, isPending: orgsPending } = useListOrganizations()
  const search = Route.useSearch()
  const hintedOrgSlug = useMemo(() => consumeGithubSetupOrgHint(), [])
  const candidateOrgSlug = search.orgSlug ?? hintedOrgSlug

  const { data: existingOrgSlug, isPending: existingOrgPending } = useQuery({
    queryKey: ["github-installation-org-lookup", search.installation_id],
    queryFn: async () => {
      const res = await userClient.api.v1.me.github.installations[
        ":installationId"
      ].organization.$get({
        param: { installationId: String(search.installation_id) },
      })
      const json = await readApiJson(res, {
        emptyOn: [404],
        empty: null,
        message: "Failed to look up installation organization",
      })
      return json?.orgSlug ?? null
    },
    enabled: !!search.installation_id,
  })

  if (existingOrgPending || orgsPending) {
    return (
      <AppShell>
        <GithubSetupMain>
          <TitleBlock
            size="page"
            title="Linking GitHub installation"
            description="Checking your GitHub App installation…"
          />
          <div className="mt-section">
            <PageBodySkeleton label="Loading GitHub setup" />
          </div>
        </GithubSetupMain>
      </AppShell>
    )
  }

  if (!search.installation_id) return <MissingInstallationIdView />

  const organization = resolveGithubSetupOrganization({
    existingOrgSlug,
    candidateOrgSlug,
    organizationSlugs: organizations?.map((org) => org.slug) ?? [],
  })

  if (organization.kind === "existing") {
    return (
      <Navigate
        to="/$orgSlug/github/setup"
        params={{ orgSlug: organization.orgSlug }}
        replace
      />
    )
  }
  if (organization.kind === "missing") return <MissingPreferredOrgView />

  return (
    <ConnectGithubView
      installationId={search.installation_id}
      selectedOrganizationSlug={organization.orgSlug}
      connectionId={search.connectionId}
    />
  )
}
