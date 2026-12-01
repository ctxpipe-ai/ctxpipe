import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { Checkbox } from "@/components/ui/Checkbox"
import { InlineAlert } from "@/components/ui/InlineAlert"
import {
  Skeleton,
  SkeletonButton,
  SkeletonCapLine,
} from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import {
  OrganizationPicker,
  OrganizationPickerSkeleton,
} from "@/features/auth/OrganizationPicker"

import { AuthPanel } from "./AuthPanel"

const WRITE_SCOPE = "ctxpipe:write"

const SCOPE_TEXT: Record<string, string> = {
  "ctxpipe:read":
    "Read context: knowledge, code and the knowledge graph of the selected organizations.",
  openid: "Confirm who you are.",
  profile: "See your name and picture.",
  email: "See your email address.",
  offline_access: "Stay connected when you are not signed in.",
}

type OAuthConsentOrganization = {
  id: string
  name: string
  slug: string
}

/**
 * The consent page of the OAuth flow, where a person lets an MCP client such as
 * Claude use ctxpipe. The person ticks the organizations and the optional write
 * scope, then allows or denies the request. Use `OAuthOrganizationSelector`
 * when the flow only asks for one organization.
 */
export function OAuthConsent({
  clientId,
  scopes,
  organizations,
  defaultOrganizationIds,
  error = null,
  isSubmitting = null,
  onAllow,
  onDeny,
}: {
  clientId: string | null
  scopes: string[]
  /** The orgs of the user. Empty when they could not be loaded. */
  organizations: OAuthConsentOrganization[]
  /** Ticked at first: the current org. */
  defaultOrganizationIds: string[]
  error?: string | null
  isSubmitting?: "allow" | "deny" | null
  /**
   * Receives the scopes the user allows (write only when ticked) and the
   * ticked orgs (at least one).
   */
  onAllow: (allowedScopes: string[], organizationIds: string[]) => void
  onDeny: () => void
}) {
  const [allowWrite, setAllowWrite] = useState(false)
  const [organizationIds, setOrganizationIds] = useState(defaultOrganizationIds)
  const fixedScopes = scopes.filter((scope) => scope !== WRITE_SCOPE)
  const requestsWrite = scopes.includes(WRITE_SCOPE)
  const allowedScopes = allowWrite ? scopes : fixedScopes
  return (
    <main className="mx-auto max-w-xl px-6 py-16 text-foreground">
      <AuthPanel>
        <TitleBlock
          size="page"
          title="Authorize client"
          description="The client below asks for access to ctxpipe data. It can reach only the organizations you select. You can change them later in Connected apps."
        />

        {organizations.length > 0 ? (
          <OrganizationPicker
            organizations={organizations}
            value={organizationIds}
            onChange={setOrganizationIds}
          />
        ) : (
          <InlineAlert variant="error" title="Organizations unavailable">
            We could not load your organizations. Reload the page before you
            allow access.
          </InlineAlert>
        )}

        <div className="space-y-related">
          <p className="type-body">
            <span className="text-muted-foreground">Client ID:</span>{" "}
            <span className="font-mono">{clientId ?? "unknown"}</span>
          </p>
          <div className="flex flex-col gap-pair">
            <p className="type-body text-muted-foreground">Requested access:</p>
            {fixedScopes.length > 0 ? (
              <ul className="flex list-disc flex-col gap-pair pl-5 text-foreground">
                {fixedScopes.map((scope) => (
                  <li key={scope} className="type-body">
                    {SCOPE_TEXT[scope] ?? (
                      <span className="font-mono text-xs">{scope}</span>
                    )}
                  </li>
                ))}
              </ul>
            ) : requestsWrite ? null : (
              <p className="type-body">No access requested.</p>
            )}
            {requestsWrite ? (
              // The write choice is apart from the list of fixed scopes.
              <Checkbox
                isSelected={allowWrite}
                onChange={setAllowWrite}
                className="mt-related"
              >
                Also allow changes: propose and record knowledge in the selected
                organizations. Leave this off for read-only access.
              </Checkbox>
            ) : null}
          </div>
        </div>

        {error ? (
          <InlineAlert variant="error" title="Could not continue">
            {error}
          </InlineAlert>
        ) : null}

        <div className="flex justify-end gap-3">
          <Button
            variant="outline"
            className="rounded-md"
            isDisabled={isSubmitting !== null}
            isPending={isSubmitting === "deny"}
            onPress={onDeny}
          >
            Deny
          </Button>
          <Button
            className="rounded-md"
            isDisabled={
              isSubmitting !== null ||
              organizationIds.length === 0 ||
              allowedScopes.length === 0
            }
            isPending={isSubmitting === "allow"}
            onPress={() => onAllow(allowedScopes, organizationIds)}
          >
            Allow
          </Button>
        </div>
      </AuthPanel>
    </main>
  )
}

/**
 * The box of the consent page while the session and the organizations load:
 * the title, the organization picker, the request and the two actions.
 */
export function OAuthConsentSkeleton() {
  return (
    <main className="mx-auto max-w-xl px-6 py-16 text-foreground">
      <AuthPanel aria-label="Loading authorization">
        <div className="flex flex-col gap-pair">
          <SkeletonCapLine className="type-title" boneClassName="w-56" />
          {/* The description is two lines: two cap lines with pair between
            them have the height of a trimmed paragraph of two lines. */}
          <SkeletonCapLine className="type-body" boneClassName="w-full" />
          <SkeletonCapLine className="type-body" boneClassName="w-2/3" />
        </div>
        <OrganizationPickerSkeleton />
        <div aria-hidden className="space-y-related">
          <SkeletonCapLine className="type-body" boneClassName="w-56" />
          {/* The usual request of the plugin: read, offline access and the
              write choice. */}
          <div className="flex flex-col gap-pair">
            <SkeletonCapLine className="type-body" boneClassName="w-36" />
            <div className="flex flex-col gap-pair pl-5">
              <SkeletonCapLine className="type-body" boneClassName="w-72" />
              <SkeletonCapLine className="type-body" boneClassName="w-40" />
              <SkeletonCapLine className="type-body" boneClassName="w-64" />
            </div>
            <div className="flex items-center gap-2">
              <Skeleton className="size-4.5 shrink-0" />
              <div className="flex min-w-0 flex-1 flex-col gap-pair">
                <SkeletonCapLine className="type-body" boneClassName="w-full" />
                <SkeletonCapLine className="type-body" boneClassName="w-1/2" />
              </div>
            </div>
          </div>
        </div>
        <div aria-hidden className="flex justify-end gap-3">
          <SkeletonButton label="Deny" />
          <SkeletonButton label="Allow" />
        </div>
      </AuthPanel>
    </main>
  )
}
