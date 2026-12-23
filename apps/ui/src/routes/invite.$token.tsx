import { AuthView } from "@daveyplate/better-auth-ui"
import { useQuery } from "@tanstack/react-query"
import { createFileRoute } from "@tanstack/react-router"
import { z } from "zod"

import {
  AuthFrame,
  AuthLogoBadge,
  AuthLogoCard,
  authLogoCardPaddingTop,
} from "@/components/Logo/Logo"
import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { Link } from "@/components/ui/Link"
import { SkeletonLine, useSkeletonHold } from "@/components/ui/Skeleton"
import { AuthNotice } from "@/features/auth/AuthNotice"
import {
  betterAuthAuthViewClassNames,
  betterAuthEmailPlaceholder,
} from "@/features/auth/betterAuthShellClassNames"
import { SignUpPolicies } from "@/features/auth/SignUpPolicies"
import { useInviteLinkEmail } from "@/features/early-access/invite-link-email"
import { apiFetch, readApiJson, retryQuery } from "@/lib/api-result"
import { useGetAuthConfig } from "@/lib/useGetAuthConfig"

import { EARLY_ACCESS_CONTACT_EMAIL } from "../../../../shared/early-access.js"

// Not under `/.auth`: the invite emails of the CRM link to
// `/invite/<token>` (the contract of CTX-1987).
export const Route = createFileRoute("/invite/$token")({
  ssr: false,
  component: InviteRoute,
})

function InviteRoute() {
  const { token } = Route.useParams()
  return <InvitePage token={token} />
}

/**
 * The page of an early-access invite link from the ctxpipe team (CTX-1989).
 * The backend checks the token and, when it can still make an account, keeps
 * it in an HttpOnly cookie that the sign-up reads, also after a round trip to
 * GitHub or Google. The email field starts with the address of the link's
 * fragment (CTX-2014). The person can change it, because the gate keys on the
 * token.
 */
export function InvitePage({ token }: { token: string }) {
  const invitedEmail = useInviteLinkEmail()
  const { isPending: socialPending } = useGetAuthConfig()
  const invite = useQuery({
    queryKey: ["early-access-invite", token],
    queryFn: async () => {
      const res = await apiFetch("/.auth/api/v1/public/early-access-invite", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      })
      return z
        .object({ valid: z.boolean() })
        .parse(
          await readApiJson(res, { message: "We could not check your invite" }),
        )
    },
    retry: retryQuery,
    // One check for each visit. A refetch during the sign-up would find the
    // invite used. A later visit checks again: an operator can revoke it.
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  })
  const checking = useSkeletonHold(invite.isPending || socialPending)

  if (invite.isError) {
    return (
      <AuthFrame>
        <AuthLogoCard>
          <div className="grid gap-related">
            <InlineAlert
              variant="warning"
              title="We could not check your invite"
            >
              <p>Check your connection, then try again.</p>
            </InlineAlert>
            <Button
              variant="secondary"
              className="w-full rounded-md"
              onPress={() => void invite.refetch()}
            >
              Try again
            </Button>
          </div>
        </AuthLogoCard>
      </AuthFrame>
    )
  }
  if (checking || invite.isPending || socialPending) {
    return (
      <AuthFrame>
        {/* The card of the sign-up or of the notice, with its title and form. */}
        <AuthLogoCard>
          <div className="grid gap-related" aria-busy>
            <span className="sr-only">Checking your invite</span>
            <SkeletonLine className="h-5 w-36" />
            <SkeletonLine className="h-4 w-full" />
            <SkeletonLine className="mt-related h-10 w-full" />
            <SkeletonLine className="h-10 w-full" />
            <SkeletonLine className="h-10 w-full" />
          </div>
        </AuthLogoCard>
      </AuthFrame>
    )
  }
  if (!invite.data.valid) {
    return (
      <AuthNotice
        title="This invite is no longer valid"
        description="The link has expired, was already used, or was canceled. Ask us for a new one."
      >
        <Button
          variant="primary"
          className="w-full rounded-md"
          href={`mailto:${EARLY_ACCESS_CONTACT_EMAIL}?subject=${encodeURIComponent("A new ctxpipe invite link")}`}
        >
          Contact us
        </Button>
        <p className="type-body text-muted-foreground">
          Already have an account? <Link href="/.auth/sign-in">Sign in</Link>
        </p>
      </AuthNotice>
    )
  }

  return (
    <AuthFrame>
      <div className="relative mx-auto max-w-sm">
        <AuthLogoBadge />
        <AuthView
          pathname="sign-up"
          redirectTo="/onboarding"
          defaultEmail={invitedEmail}
          className={authLogoCardPaddingTop}
          classNames={betterAuthAuthViewClassNames}
          // Only hosted ctxpipe has valid invites.
          cardFooter={<SignUpPolicies />}
          localization={{
            EMAIL_PLACEHOLDER: betterAuthEmailPlaceholder,
            SIGN_UP: "You're invited",
            SIGN_UP_DESCRIPTION:
              "Create your ctxpipe account. The invite works for one account.",
          }}
        />
      </div>
    </AuthFrame>
  )
}
