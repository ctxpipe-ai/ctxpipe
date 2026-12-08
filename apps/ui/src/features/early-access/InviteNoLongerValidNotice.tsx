import { AuthFrame, AuthLogoCard } from "@/components/Logo/Logo"
import { Button } from "@/components/ui/Button"
import { Link } from "@/components/ui/Link"

import { EARLY_ACCESS_CONTACT_EMAIL } from "../../../../../shared/early-access.js"

/**
 * The invite page for an invite link that is expired, used or not valid
 * (CTX-1989): the next step is a new link from the ctxpipe team.
 */
export function InviteNoLongerValidNotice() {
  return (
    <AuthFrame>
      <AuthLogoCard className="text-center">
        <h2 className="type-heading text-zinc-100">
          This invite is no longer valid
        </h2>
        <p className="mt-pair type-body text-muted-foreground">
          Contact us for a new invite link.
        </p>
        <Button
          variant="primary"
          className="mt-related w-full rounded-md"
          href={`mailto:${EARLY_ACCESS_CONTACT_EMAIL}?subject=${encodeURIComponent("A new ctxpipe invite link")}`}
        >
          Contact us
        </Button>
        <p className="mt-related type-body text-muted-foreground">
          Already have an account? <Link href="/.auth/sign-in">Sign in</Link>
        </p>
      </AuthLogoCard>
    </AuthFrame>
  )
}
