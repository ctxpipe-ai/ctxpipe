import { AuthFrame, AuthLogoCard } from "@/components/Logo/Logo"
import { Link } from "@/components/ui/Link"

import {
  EARLY_ACCESS_CONTACT_EMAIL,
  EARLY_ACCESS_REQUIRED_MESSAGE,
} from "../../../../../shared/early-access.js"

/**
 * The page after the early-access gate refused a sign-up (CTX-1989): the
 * person is on the waitlist, and an invite link is the way in.
 */
export function EarlyAccessWaitlistNotice() {
  return (
    <AuthFrame>
      <AuthLogoCard className="text-center">
        <h2 className="type-heading text-zinc-100">You're on the waitlist</h2>
        <p className="mt-pair type-body text-muted-foreground">
          {EARLY_ACCESS_REQUIRED_MESSAGE}
        </p>
        <p className="mt-related type-body text-muted-foreground">
          Have an invite link? Open it to create your account. Questions?{" "}
          <Link href={`mailto:${EARLY_ACCESS_CONTACT_EMAIL}`}>Contact us</Link>.
        </p>
        <p className="mt-related type-body">
          <Link href="/.auth/sign-in">Back to sign in</Link>
        </p>
      </AuthLogoCard>
    </AuthFrame>
  )
}
