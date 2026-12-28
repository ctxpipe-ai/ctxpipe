import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"

/**
 * The content of an auth card when a request that the form needs failed: the
 * title says what did not load, and the button sends the request again.
 */
export function AuthLoadFailed(props: { title: string; onRetry: () => void }) {
  return (
    <div className="grid gap-related">
      <InlineAlert variant="warning" title={props.title}>
        <p>Check your connection, then try again.</p>
      </InlineAlert>
      <Button
        variant="secondary"
        className="w-full rounded-md"
        onPress={props.onRetry}
      >
        Try again
      </Button>
    </div>
  )
}
