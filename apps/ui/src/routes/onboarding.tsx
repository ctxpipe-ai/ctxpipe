import { useQuery, useQueryClient } from "@tanstack/react-query"
import { createFileRoute, Navigate, useRouter } from "@tanstack/react-router"
import { useEffect, useState } from "react"
import { toast } from "sonner"

import { completeOnboarding } from "@/components/onboarding/complete-onboarding"
import { OnboardingCreateOrgSlide } from "@/components/onboarding/OnboardingCreateOrgSlide"
import { OnboardingHowItWorksSlide } from "@/components/onboarding/OnboardingHowItWorksSlide"
import { OnboardingPageShell } from "@/components/onboarding/OnboardingPageShell"
import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { Link } from "@/components/ui/Link"
import { PageBodySkeleton } from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { userClient } from "@/lib/api"
import { readApiJson, retryQuery } from "@/lib/api-result"
import { authClient, useListOrganizations, useSession } from "@/lib/auth-client"
import { onboardingHandOffFlag } from "@/lib/session-flags"
import { sessionUser } from "@/lib/session-user"

import {
  EARLY_ACCESS_CONTACT_EMAIL,
  EARLY_ACCESS_JOIN_ONLY,
} from "../../../../shared/early-access.js"

export const Route = createFileRoute("/onboarding")({
  ssr: false,
  component: OnboardingPageContent,
})

const FINISH_ERROR =
  "Could not finish onboarding. Try again. If it fails again, sign out, then sign in."

/**
 * A user with no organization reads the welcome slide, then creates one. A
 * user who joined an organization reads the welcome slide only. Both then
 * open Home, where the Get started guide has the next steps (GitHub and the
 * first Workspace). Home fades in when its first data is ready. During the
 * early access of hosted ctxpipe, a user who came through an organization
 * invitation cannot create an organization (CTX-2154): with no organization,
 * this user reads how to join one.
 */
export function OnboardingPageContent() {
  const { data: session, isPending } = useSession()
  const router = useRouter()
  const queryClient = useQueryClient()
  const { data: organizations, isPending: orgsPending } = useListOrganizations()
  const [step, setStep] = useState<"how-it-works" | "create-org">(
    "how-it-works",
  )

  const [isJoinerLocked, setIsJoinerLocked] = useState<boolean | null>(null)
  const [sceneFailed, setSceneFailed] = useState(false)
  const [sceneReady, setSceneReady] = useState(false)
  const [completing, setCompleting] = useState(false)

  useEffect(() => {
    if (sceneReady || sceneFailed) return
    const timer = window.setTimeout(() => {
      setSceneReady(true)
    }, 1600)
    return () => window.clearTimeout(timer)
  }, [sceneReady, sceneFailed])

  // Fixed on arrival: the organization that a user creates here must not
  // make the user a joiner.
  useEffect(() => {
    if (orgsPending || organizations == null) return
    setIsJoinerLocked((prev) => {
      if (prev !== null) return prev
      return organizations.length > 0
    })
  }, [organizations, orgsPending])

  const user = sessionUser(session)
  // Only for a user with no organization: a joiner creates none.
  const onboardingState = useQuery({
    queryKey: ["user-onboarding", user?.id],
    queryFn: async () =>
      readApiJson(await userClient.api.v1.onboarding.user.$get(), {
        message: "We could not load your account",
      }),
    enabled: user !== null && isJoinerLocked === false,
    retry: retryQuery,
  })

  // Signed out (e.g. an expired verification link landed here): the
  // organization data below never arrives, so do not wait for it.
  if (!isPending && !session) return <Navigate to="/.auth/sign-in" replace />
  if (
    isPending ||
    orgsPending ||
    isJoinerLocked === null ||
    (!isJoinerLocked && onboardingState.isPending)
  ) {
    return (
      <OnboardingPageShell
        sceneReady={false}
        sceneFailed={false}
        onSceneLoad={() => {}}
        onSceneError={() => {}}
      >
        <div className="mx-auto max-w-2xl">
          <PageBodySkeleton label="Preparing onboarding" />
        </div>
      </OnboardingPageShell>
    )
  }
  if (!session) return <Navigate to="/.auth/sign-in" replace />

  // Onboarding is complete already, for example when the page mounts again
  // while `finish` runs, or when the user comes back through the browser
  // history. Open `/`. The hand-off flag that `finish` set still holds Home
  // for the fade.
  if (user?.onboardingCompletedAt && !completing && organizations?.length) {
    return (
      <Navigate
        to="/"
        search={{
          error: undefined,
          error_description: undefined,
          pendingAccountClaim: undefined,
        }}
        replace
      />
    )
  }

  /**
   * Finish onboarding for both paths: make the org active, mark the user
   * (and, for an owner or admin, the org) complete, then open Home.
   */
  const finish = async (slug: string) => {
    if (completing) return
    setCompleting(true)
    // Before onboarding completes: Home reads the flag when it mounts, also
    // after this page mounts again and opens `/`. A failed call keeps the
    // flag, because the page that mounts again can still open Home. Home
    // clears the flag.
    onboardingHandOffFlag.set()
    const organization = organizations?.find((org) => org.slug === slug)
    try {
      // The request that creates an organization also makes it active.
      if (organization) {
        await authClient.organization.setActive({
          organizationId: organization.id,
          fetchOptions: { throw: true },
        })
      }
      await completeOnboarding(slug, queryClient)
    } catch {
      setCompleting(false)
      toast.error(FINISH_ERROR)
      return
    }
    // Home reads the flag and fades in when its first data is ready.
    void router.navigate({
      to: "/$orgSlug",
      params: { orgSlug: slug },
      replace: true,
    })
  }

  const joinedSlug = organizations?.[0]?.slug

  return (
    <OnboardingPageShell
      sceneReady={sceneReady}
      sceneFailed={sceneFailed}
      onSceneLoad={() => {
        setSceneReady(true)
        setSceneFailed(false)
      }}
      onSceneError={() => {
        setSceneReady(true)
        setSceneFailed(true)
      }}
    >
      {!isJoinerLocked && !onboardingState.data ? (
        <div className="mx-auto max-w-md text-left">
          <InlineAlert
            variant="warning"
            title="We could not load your account"
            actions={
              <Button
                isPending={onboardingState.isFetching}
                onPress={() => void onboardingState.refetch()}
              >
                Try again
              </Button>
            }
          >
            <p>Check your connection, then try again.</p>
          </InlineAlert>
        </div>
      ) : !isJoinerLocked && !onboardingState.data?.canCreateOrganization ? (
        <>
          <TitleBlock
            size="onboarding"
            title="Join your team's organization"
            description={EARLY_ACCESS_JOIN_ONLY}
          />
          <div className="mx-auto mt-group grid max-w-md gap-related type-body text-balance text-muted-foreground">
            <p>
              Open the link in your invitation email. No invitation? Ask a
              teammate to send you one.
            </p>
            <p>
              Need your own organization?{" "}
              <Link href={`mailto:${EARLY_ACCESS_CONTACT_EMAIL}`}>
                Contact us
              </Link>
              .
            </p>
          </div>
        </>
      ) : step === "how-it-works" ? (
        <OnboardingHowItWorksSlide
          actionLabel={isJoinerLocked ? "Get started" : "Next"}
          isPending={completing}
          onNext={() => {
            if (!isJoinerLocked) {
              setStep("create-org")
              return
            }
            if (joinedSlug) void finish(joinedSlug)
          }}
        />
      ) : (
        <OnboardingCreateOrgSlide
          userEmail={user?.email}
          finishing={completing}
          onFinish={(slug) => void finish(slug)}
        />
      )}
    </OnboardingPageShell>
  )
}
