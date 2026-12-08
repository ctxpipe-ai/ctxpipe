import type { ReactNode } from "react"

import { AuthFrame, AuthLogoCard } from "@/components/Logo/Logo"
import { TitleBlock } from "@/components/ui/TitleBlock"

/**
 * A page of the early access of hosted ctxpipe (CTX-1989) that ends a sign-up
 * with a next step: the waitlist page after a refused sign-up, and the invite
 * page of an invite link that is no longer valid. Its text is left-aligned
 * on both pages: the copy of the waitlist page is longer than two lines, and
 * the two pages share one layout. The children are the groups below the
 * title, with the `group` space: the next steps, the actions, and the way to
 * sign in.
 */
export function EarlyAccessNotice(props: {
  title: string
  description: ReactNode
  children: ReactNode
}) {
  return (
    <AuthFrame>
      <AuthLogoCard>
        <div className="grid gap-group">
          <TitleBlock
            size="section"
            title={props.title}
            description={props.description}
          />
          {props.children}
        </div>
      </AuthLogoCard>
    </AuthFrame>
  )
}
