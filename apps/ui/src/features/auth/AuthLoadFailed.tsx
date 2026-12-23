import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"

/**
 * The content of an auth card when a request that the form needs failed: the
 * title says what did not load, and the button sends the request again.
 */
export function AuthLoadFailed(props: { title: string; onRetry: () => void }) {
  return (
    <InlineAlert
      variant="warning"
      title={props.title}
      // The auth card is the frame.
      framed={false}
      actions={<Button onPress={props.onRetry}>Try again</Button>}
    >
      <p>Check your connection, then try again.</p>
    </InlineAlert>
  )
}
