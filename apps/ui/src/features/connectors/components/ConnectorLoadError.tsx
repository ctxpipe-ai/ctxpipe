import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"

/** The body of a setup dialog whose connection did not load. */
export function ConnectorLoadError(props: {
  /** The name of the provider, for example "Granola". */
  name: string
  onRetry: () => void
}) {
  return (
    <div className="space-y-related">
      <InlineAlert variant="error">
        Could not load the {props.name} connector.
      </InlineAlert>
      <Button
        variant="secondary"
        className="rounded-md"
        onPress={props.onRetry}
      >
        Retry
      </Button>
    </div>
  )
}
