import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { Checkbox } from "@/components/ui/Checkbox"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { SkeletonButton } from "@/components/ui/Skeleton"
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
  const allowedScopes = allowWrite
    ? scopes
    : scopes.filter((scope) => scope !== WRITE_SCOPE)
  return (
    <main className="mx-auto max-w-xl px-6 py-16 text-foreground">
      <AuthPanel>
        <ConsentTitle />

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

function ConsentTitle() {
  return (
    <TitleBlock
      size="page"
      title="Authorize client"
      description="The client below asks for access to ctxpipe data. It can reach only the organizations you select. You can change them later in Connected apps."
    />
  )
}

/** The client and the scopes it asks for, with the write choice. */
function RequestedAccess(props: {
  clientId: string | null
  scopes: string[]
  allowWrite: boolean
  onAllowWriteChange: (allowWrite: boolean) => void
  isDisabled?: boolean
}) {
  const fixedScopes = props.scopes.filter((scope) => scope !== WRITE_SCOPE)
  const requestsWrite = props.scopes.includes(WRITE_SCOPE)
  return (
    <div className="space-y-related">
      <p className="type-body">
        <span className="text-muted-foreground">Client ID:</span>{" "}
        <span className="font-mono">{props.clientId ?? "unknown"}</span>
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
          <Checkbox
            isSelected={props.allowWrite}
            onChange={props.onAllowWriteChange}
            isDisabled={props.isDisabled}
          >
            Also allow changes: propose and record knowledge in the selected
            organizations. Leave this off for read-only access.
          </Checkbox>
        ) : null}
      </div>
    </div>
  )
}

/**
 * The consent page while the session and the organizations load. The title
 * and the request come from the URL, so they show as text, and they wrap as
 * on the loaded page. The organizations and the actions are bones.
 */
export function OAuthConsentSkeleton(props: {
  clientId: string | null
  scopes: string[]
}) {
  return (
    <main className="mx-auto max-w-xl px-6 py-16 text-foreground">
      <AuthPanel aria-label="Loading authorization">
        <ConsentTitle />
        <OrganizationPickerSkeleton />
        <RequestedAccess
          clientId={props.clientId}
          scopes={props.scopes}
          allowWrite={false}
          onAllowWriteChange={() => undefined}
          isDisabled
        />
        <div aria-hidden className="flex justify-end gap-3">
          <SkeletonButton label="Deny" />
          <SkeletonButton label="Allow" />
        </div>
      </AuthPanel>
    </main>
  )
}
