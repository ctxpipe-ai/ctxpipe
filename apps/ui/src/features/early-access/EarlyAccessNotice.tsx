import type { ReactNode } from "react"

import { AuthFrame, AuthLogoCard } from "@/components/Logo/Logo"
import { TitleBlock } from "@/components/ui/TitleBlock"

/**
 * A page of the early access of hosted ctxpipe (CTX-1989) that ends a sign-up
 * with a next step: the waitlist page after a refused sign-up, and the invite
 * page of an invite link that is no longer valid. The children are the next
 * steps: links or a button.
 */
export function EarlyAccessNotice(props: {
  title: string
  description: ReactNode
  children: ReactNode
}) {
  return (
    <AuthFrame>
      <AuthLogoCard className="text-center">
        <TitleBlock
          size="section"
          title={props.title}
          description={props.description}
          className="justify-center"
        />
        <div className="mt-related grid gap-related">{props.children}</div>
      </AuthLogoCard>
    </AuthFrame>
  )
}
