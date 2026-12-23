import { AuthView } from "@daveyplate/better-auth-ui"
import { useMutation, useQuery } from "@tanstack/react-query"
import { createFileRoute, useRouterState } from "@tanstack/react-router"
import type { FormEvent } from "react"
import { useEffect, useMemo, useRef, useState } from "react"

import {
  AuthFrame,
  AuthLogoBadge,
  AuthLogoCard,
  authCardPaddingTop,
  authLogoCardPaddingTop,
} from "@/components/Logo/Logo"
import { Button } from "@/components/ui/Button"
import { Link } from "@/components/ui/Link"
import { PageBodySkeleton } from "@/components/ui/Skeleton"
import { Spinner } from "@/components/ui/spinner"
import { acceptInvitationThenRedirect } from "@/features/auth/accept-invitation"
import { AuthLoadFailed } from "@/features/auth/AuthLoadFailed"
import { AuthNotice } from "@/features/auth/AuthNotice"
import {
  betterAuthAuthViewClassNames,
  betterAuthEmailPlaceholder,
} from "@/features/auth/betterAuthShellClassNames"
import {
  decideInviteAccept,
  inviteSignInHref,
  inviteSignOutHref,
} from "@/features/auth/invite-accept-decision"
import {
  type InviteAcceptError,
  inviteAcceptError,
} from "@/features/auth/invite-accept-error"
import { InviteAcceptErrorNotice } from "@/features/auth/InviteAcceptErrorNotice"
import { InviteWrongAccountNotice } from "@/features/auth/InviteWrongAccountNotice"
import { SignUpPolicies } from "@/features/auth/SignUpPolicies"
import { apiFetch, readApiJson, retryQuery } from "@/lib/api-result"
import { authClient, useSession } from "@/lib/auth-client"
import { getAuthContinuationProps } from "@/lib/auth-continuation"
import { safeAuthRedirectPath } from "@/lib/safe-auth-redirect"
import { useGetAuthConfig } from "@/lib/useGetAuthConfig"

import { EARLY_ACCESS_CONTACT_EMAIL } from "../../../../shared/early-access.js"

export const Route = createFileRoute("/.auth/$authView")({
  ssr: false,
  component: AuthViewRoute,
})

type InvitationDetails = {
  email: string
  organizationName: string
}

type InviteAcceptSignUpProps = {
  invitationId?: string
  invitationEmail?: string
  redirectTo?: string
}

function AuthStatusMessage({ message }: { message: string }) {
  return (
    <div className="flex min-h-[12rem] flex-col items-center justify-center gap-3 text-center">
      <Spinner className="h-5 w-5 text-zinc-400" />
      <p className="type-body text-zinc-400">{message}</p>
    </div>
  )
}

/**
 * Lets a person who got an invitation by email create an account and accept the invitation in one form.
 * The props replace the URL query values, so that the stories can render each state.
 */
export function InviteAcceptSignUp(props: InviteAcceptSignUpProps = {}) {
  const { data: session, isPending: sessionPending } = useSession()
  const authConfig = useGetAuthConfig()
  const params = useMemo(
    () =>
      typeof window === "undefined"
        ? new URLSearchParams("")
        : new URLSearchParams(window.location.search),
    [],
  )
  const currentLocation =
    typeof window === "undefined"
      ? "/.auth/accept-invitation"
      : `${window.location.pathname}${window.location.search}`
  const invitationId = props.invitationId ?? params.get("invitationId") ?? ""
  const redirectTo =
    typeof window === "undefined"
      ? "/onboarding"
      : safeAuthRedirectPath(
          props.redirectTo ?? params.get("redirectTo"),
          "/onboarding",
          window.location.origin,
        )
  const invitationEmailFromUrl =
    props.invitationEmail ?? params.get("email") ?? null
  const [name, setName] = useState("")
  const [password, setPassword] = useState("")
  const [confirmPassword, setConfirmPassword] = useState("")
  // A form input problem, shown under the form.
  const [error, setError] = useState<string | null>(null)
  // A failed sign-up or accept, shown in place of the form with a next step.
  const [failure, setFailure] = useState<InviteAcceptError | null>(null)
  // Set when sign-up needs the address verified first: there is no session
  // until they click the emailed link, which returns here to finish joining.
  const [verifyEmailFor, setVerifyEmailFor] = useState<string | null>(null)
  const autoAcceptAttemptedRef = useRef(false)

  const invitationEmailQuery = useQuery({
    queryKey: ["public-invitation-details", invitationId],
    queryFn: async () => {
      const res = await apiFetch(
        `/.auth/api/v1/public/invitations/${encodeURIComponent(invitationId)}`,
        { credentials: "include" },
      )
      // TODO: the public invitation route is outside the Hono client, so the body is unknown.
      const json = (await readApiJson(res, {
        message: "Invitation not found or expired",
      })) as InvitationDetails
      return {
        email: json.email,
        organizationName: json.organizationName,
      }
    },
    enabled: invitationId.length > 0,
    retry: retryQuery,
  })

  const acceptInviteMutation = useMutation({
    mutationFn: async (inviteId: string) => {
      await authClient.organization.acceptInvitation({
        invitationId: inviteId,
        fetchOptions: { throw: true },
      })
    },
  })

  const signUpMutation = useMutation({
    mutationFn: async (input: {
      email: string
      name: string
      password: string
    }) => {
      autoAcceptAttemptedRef.current = true
      const result = await authClient.signUp.email({
        email: input.email,
        password: input.password,
        name: input.name,
        callbackURL: currentLocation,
        fetchOptions: { throw: true },
      })
      if (!result.token) {
        setVerifyEmailFor(input.email)
        return
      }
      await acceptInvitationThenRedirect(
        () => acceptInviteMutation.mutateAsync(invitationId),
        () => window.location.assign(redirectTo),
      )
    },
    onError: (err) => setFailure(inviteAcceptError(err)),
  })

  const sessionEmail =
    session && typeof session.user.email === "string"
      ? session.user.email
      : null
  const invitationEmail =
    invitationEmailQuery.data?.email ?? invitationEmailFromUrl ?? null
  const decision = decideInviteAccept({
    sessionEmail,
    invitationEmail,
    invitationConfirmed: Boolean(invitationEmailQuery.data?.email),
  })

  useEffect(() => {
    if (sessionPending) return
    if (session && !invitationId) {
      window.location.assign(redirectTo)
      return
    }
    if (decision.kind !== "accept") return
    if (autoAcceptAttemptedRef.current) return
    autoAcceptAttemptedRef.current = true
    void acceptInvitationThenRedirect(
      () => acceptInviteMutation.mutateAsync(invitationId),
      () => window.location.assign(redirectTo),
    ).catch((err) => setFailure(inviteAcceptError(err)))
  }, [
    session,
    sessionPending,
    invitationId,
    redirectTo,
    decision.kind,
    acceptInviteMutation,
  ])

  if (sessionPending) {
    return <PageBodySkeleton label="Loading sign-in" />
  }
  if (decision.kind === "wrong-account") {
    return (
      <InviteWrongAccountNotice
        sessionEmail={decision.sessionEmail}
        invitationEmail={decision.invitationEmail}
        signOutHref={inviteSignOutHref(invitationId, decision.invitationEmail)}
      />
    )
  }
  const failureShown =
    failure ??
    (invitationEmailQuery.error
      ? inviteAcceptError(invitationEmailQuery.error)
      : null)
  if (failureShown) {
    return (
      <InviteAcceptErrorNotice
        error={failureShown}
        invitationId={invitationId}
        invitationEmail={invitationEmail}
        sessionEmail={sessionEmail}
        onRetry={() => window.location.reload()}
      />
    )
  }
  if (decision.kind === "unknown" && session) {
    return <AuthStatusMessage message="Loading invitation…" />
  }
  if (verifyEmailFor) {
    return (
      <p className="type-body text-zinc-300">
        We sent an email to{" "}
        <span className="font-medium text-zinc-100">{verifyEmailFor}</span>.
        Open it to finish joining
        {invitationEmailQuery.data?.organizationName
          ? ` ${invitationEmailQuery.data.organizationName}`
          : " the organization"}
        . No email, or the link expired?{" "}
        <a
          href={inviteSignInHref(invitationId, verifyEmailFor)}
          className="text-teal-400 hover:text-teal-300 hover:underline"
        >
          Sign in
        </a>{" "}
        and we will send a new one.
      </p>
    )
  }
  if (
    decision.kind === "accept" ||
    signUpMutation.isPending ||
    acceptInviteMutation.isPending
  ) {
    return <AuthStatusMessage message="Accepting organization invite…" />
  }

  if (!invitationId) {
    return (
      <p className="type-body text-red-400">
        Missing invitation ID. Please use the invitation link from your email.
      </p>
    )
  }

  // The config says if the form needs the line with the policies.
  if (authConfig.isError) {
    return (
      <AuthLoadFailed
        title="We could not load the sign-up"
        onRetry={() => void authConfig.refetch()}
      />
    )
  }
  if (
    authConfig.isPending ||
    invitationEmailQuery.isPending ||
    !invitationEmailQuery.data
  ) {
    return <PageBodySkeleton label="Loading invitation" />
  }

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setError(null)
    if (!name.trim()) {
      setError("Enter your name.")
      return
    }
    // Better Auth's default length limits: 8 to 128 characters.
    if (password.length < 8 || password.length > 128) {
      setError("Use a password of 8 to 128 characters.")
      return
    }
    if (password !== confirmPassword) {
      setError("Passwords do not match.")
      return
    }
    signUpMutation.mutate({
      email: invitationEmailQuery.data.email,
      name: name.trim(),
      password,
    })
  }

  return (
    <form onSubmit={submit} className="grid gap-related">
      <p className="type-body text-zinc-400">
        Create your ctxpipe account to join{" "}
        <span className="font-medium text-zinc-200">
          {invitationEmailQuery.data.organizationName}
        </span>
        .
      </p>
      <label className="grid gap-pair text-sm">
        <span className="type-label text-zinc-300">Organization</span>
        <input
          type="text"
          value={invitationEmailQuery.data.organizationName}
          disabled
          className="h-10 w-full rounded-md border border-border bg-zinc-900 px-3 text-zinc-400"
        />
      </label>
      <label className="grid gap-pair text-sm">
        <span className="type-label text-zinc-300">Email</span>
        <input
          type="email"
          value={invitationEmailQuery.data.email}
          disabled
          className="h-10 w-full rounded-md border border-border bg-zinc-900 px-3 text-zinc-400"
        />
      </label>
      <label className="grid gap-pair text-sm">
        <span className="type-label text-zinc-300">Name</span>
        <input
          type="text"
          value={name}
          onChange={(event) => setName(event.target.value)}
          className="h-10 w-full rounded-md border border-border bg-zinc-950 px-3 text-zinc-100"
        />
      </label>
      <label className="grid gap-pair text-sm">
        <span className="type-label text-zinc-300">Password</span>
        <input
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          className="h-10 w-full rounded-md border border-border bg-zinc-950 px-3 text-zinc-100"
        />
      </label>
      <label className="grid gap-pair text-sm">
        <span className="type-label text-zinc-300">Confirm password</span>
        <input
          type="password"
          value={confirmPassword}
          onChange={(event) => setConfirmPassword(event.target.value)}
          className="h-10 w-full rounded-md border border-border bg-zinc-950 px-3 text-zinc-100"
        />
      </label>
      {error ? <p className="type-body text-red-400">{error}</p> : null}
      <Button
        type="submit"
        className="w-full rounded-md bg-zinc-100 text-zinc-950 hover:bg-zinc-200"
        isDisabled={signUpMutation.isPending || acceptInviteMutation.isPending}
      >
        {signUpMutation.isPending || acceptInviteMutation.isPending
          ? "Creating account…"
          : "Create account"}
      </Button>
      {authConfig.data.earlyAccess ? <SignUpPolicies /> : null}
      <p className="text-center type-body text-zinc-400">
        Already have an account?{" "}
        <a
          href={inviteSignInHref(invitationId, invitationEmailQuery.data.email)}
          className="text-teal-400 hover:text-teal-300 hover:underline"
        >
          Sign in
        </a>
      </p>
    </form>
  )
}

/**
 * The page after the early-access gate of hosted ctxpipe refused a sign-up
 * (CTX-1989): a new address is on the waitlist, and an invite link is the way
 * in. An email sign-up with an address that has an account comes here too,
 * and gets the same text, so that nobody learns which addresses have one: the
 * text fits both, and the last group is "Already have an account? Sign in".
 * Exported for Storybook.
 */
export function EarlyAccessWaitlistPage() {
  return (
    <AuthNotice
      title="ctxpipe is in early access"
      description="New accounts need an invite. If you don't have an account yet, you're on the waitlist, and we'll email you an invite."
    >
      <div className="grid gap-related type-body text-muted-foreground">
        <p>Have an invite link? Open it to create your account.</p>
        <p>
          Questions?{" "}
          <Link href={`mailto:${EARLY_ACCESS_CONTACT_EMAIL}`}>Contact us</Link>.
        </p>
      </div>
      <p className="type-body text-muted-foreground">
        Already have an account? <Link href="/.auth/sign-in">Sign in</Link>
      </p>
    </AuthNotice>
  )
}

declare module "@tanstack/react-router" {
  interface HistoryState {
    /**
     * The address of an email sign-up, for the "Check your email" page.
     * Only the history state holds it: never the URL, storage or telemetry.
     */
    verificationEmail?: string
  }
}

/**
 * The page after an email sign-up: the link is in the inbox. The sign-up
 * gives the address in the history state; a page opened in some other way
 * does not know it, and its text has no address. A sign-up with an address
 * that has an account comes here too, so the text fits that email as well.
 * Each group has at most two lines, so the text is centered. A very long
 * address wraps to more lines: it stays readable in full, which matters
 * more than the line count.
 * Exported for Storybook.
 */
export function EmailVerificationSent() {
  const email = useRouterState({
    select: (state) => state.location.state.verificationEmail,
  })
  return (
    <AuthNotice
      align="center"
      title="Check your email"
      description={
        email ? (
          <>
            We sent a link to{" "}
            <span className="block font-medium wrap-anywhere text-foreground">
              {email}
            </span>
          </>
        ) : (
          "We sent a link to your email address."
        )
      }
    >
      <p className="type-meta text-balance text-muted-foreground">
        The link works for one hour. No email? Look in your spam folder, or sign
        in to get a new link.
      </p>
      <p className="type-body">
        <Link
          // Same redirectTo as the sign-up, so a new link returns there too.
          href={`/.auth/sign-in${window.location.search}`}
        >
          Back to sign in
        </Link>
      </p>
    </AuthNotice>
  )
}

function SignOutView() {
  const startedRef = useRef(false)
  const redirectTo = useMemo(() => {
    if (typeof window === "undefined") return "/.auth/sign-in"
    return safeAuthRedirectPath(
      new URLSearchParams(window.location.search).get("redirectTo"),
      "/.auth/sign-in",
      window.location.origin,
    )
  }, [])

  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true

    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      window.location.replace(redirectTo)
    }

    const timeoutId = window.setTimeout(() => {
      finish()
    }, 4000)

    void authClient
      .signOut({
        fetchOptions: { throw: false },
      })
      .finally(() => {
        window.clearTimeout(timeoutId)
        finish()
      })

    return () => {
      window.clearTimeout(timeoutId)
    }
  }, [redirectTo])

  return (
    <main className="hero-gradient min-h-screen bg-zinc-950 text-foreground">
      <div className="mx-auto flex min-h-screen max-w-md items-center justify-center px-6 py-16">
        <div className="ctx-border ctx-surface shadow-none w-full max-w-sm px-6 py-10 text-center">
          <AuthStatusMessage message="Logging you out…" />
        </div>
      </div>
    </main>
  )
}

function AuthViewRoute() {
  const { authView } = Route.useParams()
  return <AuthViewPage authView={authView} />
}

/**
 * The page of one auth view (`/.auth/<authView>`): sign-in, sign-up, the
 * pages after a sign-up, sign-out and invitations.
 * Exported for Storybook, which has no route params.
 */
export function AuthViewPage({ authView }: { authView: string }) {
  const authConfig = useGetAuthConfig()
  const continuation =
    typeof window === "undefined"
      ? undefined
      : getAuthContinuationProps(window.location.origin, window.location.search)

  const inviteFromRedirect =
    authView === "sign-up" && continuation?.redirectTo
      ? (() => {
          try {
            const inviteUrl = new URL(
              continuation.redirectTo,
              window.location.origin,
            )
            if (inviteUrl.pathname !== "/.auth/accept-invitation") return null
            const invitationId = inviteUrl.searchParams.get("invitationId")
            if (!invitationId) return null
            const inviteEmail = inviteUrl.searchParams.get("email") ?? undefined
            return {
              invitationId,
              inviteEmail,
            }
          } catch {
            return null
          }
        })()
      : null

  if (authView === "email-verification") {
    return <EmailVerificationSent />
  }
  if (authView === "early-access") {
    return <EarlyAccessWaitlistPage />
  }
  if (authView === "sign-out") {
    return <SignOutView />
  }
  if (authView === "accept-invitation") {
    return (
      <AuthFrame>
        <AuthLogoCard>
          <h2 className="mb-related type-heading text-zinc-100">
            Accept invitation
          </h2>
          <InviteAcceptSignUp />
        </AuthLogoCard>
      </AuthFrame>
    )
  }
  if (inviteFromRedirect) {
    return (
      <AuthFrame>
        <AuthLogoCard>
          <h2 className="mb-related type-heading text-zinc-100">
            Join organization
          </h2>
          <InviteAcceptSignUp
            invitationId={inviteFromRedirect.invitationId}
            invitationEmail={inviteFromRedirect.inviteEmail}
            redirectTo="/onboarding"
          />
        </AuthLogoCard>
      </AuthFrame>
    )
  }

  // The config says if the sign-up needs the line with the policies.
  if (authView === "sign-up" && authConfig.isError) {
    return (
      <AuthFrame>
        <AuthLogoCard>
          <AuthLoadFailed
            title="We could not load the sign-up"
            onRetry={() => void authConfig.refetch()}
          />
        </AuthLogoCard>
      </AuthFrame>
    )
  }

  const showBranding = authView === "sign-in" || authView === "sign-up"

  return (
    <AuthFrame>
      <div className="relative mx-auto max-w-sm">
        {showBranding ? <AuthLogoBadge /> : null}
        {!authConfig.isPending && (
          <AuthView
            pathname={authView}
            redirectTo={continuation?.redirectTo ?? "/onboarding"}
            // The verification link sent at sign-up returns here too.
            callbackURL={continuation?.redirectTo}
            className={
              showBranding ? authLogoCardPaddingTop : authCardPaddingTop
            }
            classNames={betterAuthAuthViewClassNames}
            cardFooter={
              authView === "sign-up" && authConfig.data?.earlyAccess ? (
                <SignUpPolicies />
              ) : undefined
            }
            localization={{ EMAIL_PLACEHOLDER: betterAuthEmailPlaceholder }}
          />
        )}
      </div>
    </AuthFrame>
  )
}
