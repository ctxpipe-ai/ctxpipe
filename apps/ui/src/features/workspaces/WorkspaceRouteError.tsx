import { Link } from "@tanstack/react-router"

import { TitleBlock } from "@/components/ui/TitleBlock"

/** Route-level error UI when workspace loaders / suspense queries fail. */
export function WorkspaceRouteError(props: {
  error: unknown
  reset?: () => void
}) {
  const message =
    props.error instanceof Error && props.error.message.trim().length > 0
      ? props.error.message
      : "Could not load this Workspace."

  return (
    <main className="mx-auto max-w-lg px-6 py-16">
      <TitleBlock
        size="page"
        title="Something went wrong"
        description={message}
      />
      <p className="mt-related flex gap-4">
        {props.reset ? (
          <button
            type="button"
            onClick={props.reset}
            className="type-body text-teal-400 hover:text-teal-300 hover:underline"
          >
            Try again
          </button>
        ) : null}
        <Link
          to="/"
          search={{
            error: undefined,
            error_description: undefined,
            pendingAccountClaim: undefined,
          }}
          className="type-body text-teal-400 no-underline hover:text-teal-300 hover:underline"
        >
          Go to home
        </Link>
      </p>
    </main>
  )
}
