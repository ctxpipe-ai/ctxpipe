import { AuthView } from "@daveyplate/better-auth-ui"
import { createFileRoute } from "@tanstack/react-router"

import { authCardPaddingTop } from "@/components/Logo/Logo"
import { betterAuthAuthViewClassNames } from "@/features/auth/betterAuthShellClassNames"

export const Route = createFileRoute("/.auth/reset-password")({
  component: ResetPasswordPage,
})

/** Exported for Storybook: the same page as `/.auth/reset-password`. */
export function ResetPasswordPage() {
  return (
    <main className="mx-auto max-w-md px-6 py-16 text-zinc-100">
      <AuthView
        pathname="reset-password"
        className={authCardPaddingTop}
        classNames={betterAuthAuthViewClassNames}
      />
    </main>
  )
}
