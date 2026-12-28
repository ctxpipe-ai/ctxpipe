"use client"

import { useQuery } from "@tanstack/react-query"

import { Button } from "@/components/ui/Button"
import {
  Disclosure,
  DisclosureHeader,
  DisclosurePanel,
} from "@/components/ui/Disclosure"
import { InlineLoader } from "@/components/ui/InlineLoader"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { authClient } from "@/lib/auth-client"

import {
  atlassianConnectorKeys,
  fetchOrgAtlassianOauth,
} from "../../../queries/atlassian-connector"
import { AtlassianOauthAppSavedSection } from "../../AtlassianOauthAppSavedSection"

/** The Atlassian product that the step sets up. */
export type AtlassianProduct = "Confluence" | "Jira"

/**
 * The account link leaves the page. The connectors page reads
 * `atlassianConnectionId` or `jiraConnectionId` and opens the wizard again for
 * this connection.
 */
function atlassianLinkReturnPath(
  href: string,
  atlassianConnectionId: string,
  product: AtlassianProduct,
): string {
  const back = new URL(href)
  back.searchParams.set(
    product === "Jira" ? "jiraConnectionId" : "atlassianConnectionId",
    atlassianConnectionId,
  )
  return `${back.pathname}${back.search}`
}

type LinkAtlassianStepProps = {
  orgSlug: string
  atlassianConnectionId: string
  product?: AtlassianProduct
}

/**
 * The Confluence or Jira setup step where the person signs in with the Atlassian
 * account that installs the Forge app. The sign-in leaves the page; the
 * connectors page opens the wizard again after it.
 */
export function LinkAtlassianStep({
  orgSlug,
  atlassianConnectionId,
  product = "Confluence",
}: LinkAtlassianStepProps) {
  const meta = useQuery({
    queryKey: atlassianConnectorKeys.orgAtlassianOauth(
      orgSlug,
      atlassianConnectionId,
    ),
    queryFn: () => fetchOrgAtlassianOauth(orgSlug, atlassianConnectionId),
  })

  const useGlobalOauth = meta.data?.globalAtlassianOAuthConfigured === true

  const returnPath = () =>
    atlassianLinkReturnPath(
      window.location.href,
      atlassianConnectionId,
      product,
    )

  const openAuthorize = () => {
    const u = new URL(
      `/${orgSlug}/api/v1/org/atlassian-oauth/authorize`,
      window.location.origin,
    )
    u.searchParams.set("connectionId", atlassianConnectionId)
    u.searchParams.set("returnTo", returnPath())
    window.location.assign(u.toString())
  }

  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Link Atlassian account"
        description={
          useGlobalOauth ? (
            `Sign in with the Atlassian account that you will use to install the Forge app in ${product}.`
          ) : meta.data?.oauthAppSaved ? (
            `The 3LO app is configured for this connection. Change credentials if needed, then connect the Atlassian account you will use for ${product}/Forge.`
          ) : (
            <span className="text-amber-500/90">
              If you haven&apos;t saved your OAuth credentials yet, go back to{" "}
              <strong className="font-medium text-foreground">
                Register Atlassian OAuth app
              </strong>{" "}
              first. Otherwise reload this step after saving.
            </span>
          )
        }
      />
      {meta.isPending ? <InlineLoader label="Loading Atlassian OAuth" /> : null}
      {meta.isError ? (
        <p className="type-body text-destructive">
          Could not load org OAuth settings.
        </p>
      ) : null}
      {meta.data && useGlobalOauth ? (
        <div>
          <Button
            variant="primary"
            className="rounded-md"
            isPending={meta.isPending}
            onPress={async () => {
              // Better Auth asks for the scopes of Confluence. The route of
              // ctxpipe asks for the identity only.
              if (product === "Jira") return openAuthorize()
              await authClient.linkSocial({
                provider: "atlassian",
                callbackURL: returnPath(),
              })
            }}
          >
            Link Atlassian account
          </Button>
        </div>
      ) : null}
      {meta.data && !useGlobalOauth && meta.data.oauthAppSaved ? (
        <div className="space-y-related">
          <Disclosure defaultExpanded={false} className="w-full max-w-lg">
            <DisclosureHeader trailingPill="change">
              OAuth (3LO) app is configured
            </DisclosureHeader>
            <DisclosurePanel>
              <AtlassianOauthAppSavedSection
                embedded
                hideSavedHeading
                orgSlug={orgSlug}
                connectionId={atlassianConnectionId}
                savedClientId={meta.data.atlassianOAuthClientId ?? ""}
              />
            </DisclosurePanel>
          </Disclosure>
          <Button
            variant="primary"
            className="rounded-md"
            onPress={openAuthorize}
          >
            Link Atlassian account
          </Button>
        </div>
      ) : null}
    </div>
  )
}
