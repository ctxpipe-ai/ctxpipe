import { AccountView } from "@daveyplate/better-auth-ui"
import { createFileRoute, Navigate } from "@tanstack/react-router"

import { AppShell } from "@/components/AppShell"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { AccountSettingsNav } from "@/features/auth/AccountSettingsNav"
import { betterAuthShellClassNames } from "@/features/auth/betterAuthShellClassNames"
import { ConnectedAppsCard } from "@/features/auth/ConnectedAppsCard"
import { PersonalApiKeysCard } from "@/features/organization/OrganizationApiKeysCard"
import { useListOrganizations } from "@/lib/auth-client"

export const Route = createFileRoute("/.auth/account/$accountView")({
  component: AccountViewRoute,
})

function AccountViewRoute() {
  const { accountView } = Route.useParams()
  return (
    <AppShell>
      <AccountSettingsBody accountView={accountView} />
    </AppShell>
  )
}

/** Exported for Storybook — same UI as `/.auth/account/$accountView`. */
export function AccountSettingsBody(props: { accountView: string }) {
  const { accountView } = props
  const isApiKeys = accountView === "api-keys"
  const isConnectedApps = accountView === "connected-apps"
  const {
    data: organizations,
    isPending,
    isRefetching,
  } = useListOrganizations()

  // The delete dialog of an organization opens this view. After the last
  // organization is gone, the user creates a new one in onboarding.
  if (
    accountView === "organizations" &&
    !isPending &&
    !isRefetching &&
    organizations?.length === 0
  ) {
    return <Navigate to="/onboarding" replace />
  }

  return (
    <main className="mx-auto max-w-4xl px-2 py-2 text-zinc-100 sm:py-10 sm:pl-9 sm:pr-6">
      <TitleBlock size="page" title="User account" className="mb-group" />
      {/* One local nav for every view, also the views of better-auth-ui:
          its own nav does not list Connected apps. */}
      <div className="flex w-full grow flex-col gap-4 md:flex-row md:gap-12">
        <AccountSettingsNav current={accountView} />
        {isApiKeys ? (
          <PersonalApiKeysCard />
        ) : isConnectedApps ? (
          <ConnectedAppsCard />
        ) : (
          <AccountView
            pathname={accountView}
            hideNav
            localization={{
              PROVIDERS: "OAuth Providers",
              PROVIDERS_DESCRIPTION:
                "Connect your account with third-party OAuth services. Manage the GitHub App in Connectors.",
              LINK: "Link OAuth",
              UNLINK: "Unlink OAuth",
            }}
            classNames={betterAuthShellClassNames}
          />
        )}
      </div>
    </main>
  )
}
