import { ExternalLink } from "@/components/ui/ExternalLink"

/**
 * The line of a sign-up form that links to the Terms and the Acceptable Use
 * Policy of hosted ctxpipe. Render it only when the auth config has
 * `earlyAccess`: our policies do not apply to a self-hosted deployment.
 */
export function SignUpPolicies() {
  return (
    <p className="w-full text-center type-meta text-balance text-muted-foreground">
      By signing up, you agree to our{" "}
      {/* No line break between a link and its icon. */}
      <span className="whitespace-nowrap">
        <ExternalLink href="https://www.ctxpipe.ai/legal/terms">
          Terms
        </ExternalLink>
      </span>{" "}
      and{" "}
      <span className="whitespace-nowrap">
        <ExternalLink href="https://www.ctxpipe.ai/legal/acceptable-use">
          Acceptable Use Policy
        </ExternalLink>
        .
      </span>
    </p>
  )
}
