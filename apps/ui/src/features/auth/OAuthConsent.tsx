import {
  IconBuilding,
  IconEye,
  IconKey,
  IconMail,
  IconPlugConnected,
  IconUser,
  IconUserCheck,
  type Icon,
} from "@tabler/icons-react"
import { useId, useState, type ReactNode } from "react"

import { Button } from "@/components/ui/Button"
import { Checkbox } from "@/components/ui/Checkbox"
import { Label } from "@/components/ui/Field"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { SkeletonButton, SkeletonCapLine } from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import {
  OrganizationPicker,
  OrganizationPickerSkeleton,
} from "@/features/auth/OrganizationPicker"

import { AuthPanel } from "./AuthPanel"

const WRITE_SCOPE = "ctxpipe:write"

const SCOPE_ROWS: Record<string, { icon: Icon; text: string }> = {
  "ctxpipe:read": { icon: IconEye, text: "Search and read knowledge and code" },
  offline_access: {
    icon: IconPlugConnected,
    text: "Stay connected until you remove it",
  },
  openid: { icon: IconUserCheck, text: "Confirm who you are" },
  profile: { icon: IconUser, text: "See your name and picture" },
  email: { icon: IconMail, text: "See your email address" },
}

type OAuthConsentOrganization = {
  id: string
  name: string
  slug: string
}

/**
 * The consent page of the OAuth flow, where a person connects an MCP client
 * such as Claude Code to ctxpipe. The title names the client, and the page
 * shows the account, the access, the organizations and the place that the
 * browser goes back to. The person ticks the optional write access and, with
 * more than one organization, the organizations. Then the person allows or
 * denies the request. Use `OAuthOrganizationSelector` when the flow only asks
 * for one organization.
 */
export function OAuthConsent({
  clientId,
  clientName,
  redirectTarget,
  email,
  scopes,
  organizations,
  defaultOrganizationIds,
  error = null,
  isSubmitting = null,
  onAllow,
  onDeny,
}: {
  clientId: string | null
  /** The name that the client gave when it registered. Null when it gave none. */
  clientName: string | null
  /** Where the browser goes back to (see `redirectTarget`). */
  redirectTarget: string | null
  /** The email of the signed-in person. */
  email: string | null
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
  const [tickedOrganizationIds, setTickedOrganizationIds] = useState(
    defaultOrganizationIds,
  )
  const [onlyOrganization] = organizations.length === 1 ? organizations : []
  // With one org, the grant can only be for that org: nothing to tick.
  const organizationIds = onlyOrganization
    ? [onlyOrganization.id]
    : tickedOrganizationIds
  const allowedScopes = allowWrite
    ? scopes
    : scopes.filter((scope) => scope !== WRITE_SCOPE)
  return (
    <AuthPanel>
      <ConsentTitle clientName={clientName} email={email} />

      <RequestedAccess
        scopes={scopes}
        allowWrite={allowWrite}
        onAllowWriteChange={setAllowWrite}
      />

      {onlyOrganization ? (
        <OneOrganization organization={onlyOrganization} />
      ) : organizations.length > 0 ? (
        <OrganizationPicker
          organizations={organizations}
          value={tickedOrganizationIds}
          onChange={setTickedOrganizationIds}
        />
      ) : (
        <InlineAlert variant="error" title="Could not load organizations">
          Reload the page to try again.
        </InlineAlert>
      )}

      {error ? (
        <InlineAlert variant="error" title="Could not continue">
          {error}
        </InlineAlert>
      ) : null}

      <ConsentActions
        // A named client needs no machine ID; with no name, the ID is the only
        // other sign of the client.
        clientId={clientName ? null : clientId}
        redirectTarget={redirectTarget}
      >
        <Button
          variant="secondary"
          className="rounded-md"
          isDisabled={isSubmitting !== null}
          isPending={isSubmitting === "deny"}
          onPress={onDeny}
        >
          Deny access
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
          Allow access
        </Button>
      </ConsentActions>
    </AuthPanel>
  )
}

function ConsentTitle(props: {
  clientName: string | null
  email: string | null
}) {
  return (
    <TitleBlock
      size="page"
      // Short, so that it stays on one line on a phone, as its bone does.
      title={
        <span className="wrap-break-word">
          Connect {props.clientName ?? "an app"}
        </span>
      }
      description={
        props.email ? (
          <>
            Signed in as <span className="font-mono">{props.email}</span>
          </>
        ) : undefined
      }
    />
  )
}

/**
 * The access that the client asks for: one row for each scope, and the write
 * access as a check box on the same axis.
 */
function RequestedAccess(props: {
  scopes: string[]
  allowWrite: boolean
  onAllowWriteChange: (allowWrite: boolean) => void
  isDisabled?: boolean
}) {
  const labelId = useId()
  const fixedScopes = props.scopes.filter((scope) => scope !== WRITE_SCOPE)
  const requestsWrite = props.scopes.includes(WRITE_SCOPE)
  return (
    <div className="flex flex-col gap-pair">
      <Label id={labelId} elementType="p">
        Access
      </Label>
      {fixedScopes.length === 0 && !requestsWrite ? (
        <p className="type-body text-muted-foreground">No access requested.</p>
      ) : (
        <ul aria-labelledby={labelId} className="flex flex-col gap-pair">
          {fixedScopes.map((scope) => {
            const row = SCOPE_ROWS[scope]
            return (
              <li key={scope}>
                <IconRow icon={row?.icon ?? IconKey}>
                  {row ? row.text : <span className="font-mono">{scope}</span>}
                </IconRow>
              </li>
            )
          })}
          {requestsWrite ? (
            <li>
              <Checkbox
                isSelected={props.allowWrite}
                onChange={props.onAllowWriteChange}
                isDisabled={props.isDisabled}
              >
                Also propose and record knowledge
              </Checkbox>
            </li>
          ) : null}
        </ul>
      )}
    </div>
  )
}

/**
 * One row of the access list or the one organization, in the box of a check
 * box row: the text starts on the edge of a check box label. The icon takes
 * the 18 px box of a check box and its axis, but it draws 2 px larger on each
 * side, so that its visible stroke (not the inset of the icon set) is on the
 * edges of the check box.
 */
function IconRow(props: { icon: Icon; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2 type-body text-foreground">
      <props.icon
        aria-hidden
        stroke={1.5}
        className="-m-0.5 size-5.5 shrink-0 text-muted-foreground"
      />
      {/* The row is a flex box, which the trim of its role does not reach:
          the text trims itself, as the label of a check box does. */}
      <span className="min-w-0 trim-cap">{props.children}</span>
    </div>
  )
}

/** The one organization of a person: the grant is for it. */
function OneOrganization(props: { organization: OAuthConsentOrganization }) {
  return (
    <div className="flex flex-col gap-pair">
      <Label elementType="p">Organization</Label>
      <IconRow icon={IconBuilding}>
        {props.organization.name}{" "}
        <span className="font-mono text-muted-foreground">
          {props.organization.slug}
        </span>
      </IconRow>
    </div>
  )
}

/**
 * The two decisions, side by side at full width, as on the device approval.
 * Below them, as on the OAuth page of GitHub, the place that the browser goes
 * back to, and the client ID of a client with no name.
 */
function ConsentActions(props: {
  clientId: string | null
  redirectTarget: string | null
  children: ReactNode
}) {
  return (
    <div className="flex flex-col gap-related">
      <div className="grid grid-cols-2 gap-3">{props.children}</div>
      {props.redirectTarget || props.clientId ? (
        <p className="type-meta text-muted-foreground">
          {props.redirectTarget ? (
            <span className="block">
              After you choose, you go back to{" "}
              <span className="font-mono">{props.redirectTarget}</span>.
            </span>
          ) : null}
          {props.clientId ? (
            <span className="block break-all">
              Client ID <span className="font-mono">{props.clientId}</span>
            </span>
          ) : null}
        </p>
      ) : null}
    </div>
  )
}

/**
 * The consent page while the session, the organizations and the client name
 * load. The access and the place that the browser goes back to come from the
 * URL, so they show as text, and they wrap as on the loaded page. The title,
 * the account, the organizations and the actions are bones.
 */
export function OAuthConsentSkeleton(props: {
  scopes: string[]
  redirectTarget: string | null
}) {
  return (
    <AuthPanel aria-label="Loading authorization">
      <div aria-hidden className="flex flex-col gap-pair">
        <SkeletonCapLine className="type-title" boneClassName="w-64" />
        <SkeletonCapLine className="type-body" boneClassName="w-48" />
      </div>
      <RequestedAccess
        scopes={props.scopes}
        allowWrite={false}
        onAllowWriteChange={() => undefined}
        isDisabled
      />
      <OrganizationPickerSkeleton />
      <div aria-hidden>
        <ConsentActions clientId={null} redirectTarget={props.redirectTarget}>
          <SkeletonButton label="Deny access" />
          <SkeletonButton label="Allow access" />
        </ConsentActions>
      </div>
    </AuthPanel>
  )
}
