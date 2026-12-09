import type { ReactNode } from "react"

import { AuthFrame, AuthLogoCard } from "@/components/Logo/Logo"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { cn } from "@/lib/utils"

/**
 * An auth page that ends a step with a message and a next step, in the auth
 * card with the logo: the waitlist page after a refused sign-up, the invite
 * page of an invite link that is no longer valid, and "Check your email"
 * after an email sign-up. The children are the groups below the title, with
 * the `group` space: the help, the actions, and the way to sign in.
 * Center the text (`align="center"`) only when each group has at most two
 * lines, as an empty state does; the default is left-aligned text.
 */
export function AuthNotice(props: {
  title: string
  description: ReactNode
  align?: "start" | "center"
  children: ReactNode
}) {
  const center = props.align === "center"
  return (
    <AuthFrame>
      <AuthLogoCard>
        <div className={cn("grid gap-group", center && "text-center")}>
          <TitleBlock
            size="section"
            className={center ? "justify-center" : undefined}
            title={props.title}
            description={props.description}
          />
          {props.children}
        </div>
      </AuthLogoCard>
    </AuthFrame>
  )
}
