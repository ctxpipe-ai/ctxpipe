import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { TechnicalDetail } from "@/components/ui/TechnicalDetail"
import { ApiError } from "@/lib/api-result"

/**
 * What went wrong, in one short sentence that does not repeat the title. The
 * status says where the request failed: the client fallback message of a
 * query ("Failed to load …") only says the title again.
 */
function errorSummary(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 0) {
      // apiFetch gives status 0 for its own timeout, an abort, and a network
      // failure. Only the last one is a connection problem.
      const cause = error.cause instanceof Error ? error.cause.name : ""
      if (cause === "TimeoutError") {
        return "The server did not answer in time."
      }
      if (cause === "AbortError") {
        return "The request was stopped before it completed."
      }
      return "ctxpipe could not reach the server. Check your network connection."
    }
    if (error.status >= 500) {
      return `The server had an error (status ${error.status}).`
    }
    return `The server refused the request (status ${error.status}).`
  }
  return "ctxpipe had an error while it loaded this page."
}

/**
 * The raw reason (a server reason or an error message), or null. It can be
 * long machine text, so it shows in a small capped block. TechnicalDetail
 * hides the secret-like values (R5).
 */
function rawReason(error: unknown): string | null {
  const reason =
    error instanceof ApiError
      ? (error.body.error ??
        error.body.message ??
        // Status 0 has no body: the fetch error ("signal timed out") is the cause.
        (error.status === 0 ? error.message : undefined))
      : error instanceof Error
        ? error.message
        : null
  return reason?.trim() ? reason : null
}

/**
 * The error page of an organization route when its data does not load. It tells
 * the person what failed, shows the technical reason and the request id, and
 * lets them try again when `reset` is given.
 */
export function OrgOutletError(props: {
  title: string
  error: unknown
  reset?: () => void
}) {
  const requestId =
    props.error instanceof ApiError ? props.error.requestId : undefined
  const reason = rawReason(props.error)

  return (
    <main className="mx-auto max-w-lg px-6 py-16">
      <InlineAlert
        variant="error"
        title={props.title}
        actionsPlacement="end"
        actions={
          props.reset ? (
            <Button variant="secondary" onPress={props.reset}>
              Try again
            </Button>
          ) : undefined
        }
      >
        <p className="type-body">{errorSummary(props.error)}</p>
        {reason ? (
          <TechnicalDetail tone="error" className="mt-pair">
            {reason}
          </TechnicalDetail>
        ) : null}
        <p className="mt-related type-body text-red-200">
          {props.reset ? "Try again in a moment." : "Reload the page."}
          {requestId
            ? " If the error stays, give this request ID to the ctxpipe team:"
            : props.reset
              ? " If the error stays, reload the page."
              : null}
        </p>
        {requestId ? (
          <p className="mt-pair type-body">
            <code className="font-mono text-xs text-red-50">{requestId}</code>
          </p>
        ) : null}
      </InlineAlert>
    </main>
  )
}
