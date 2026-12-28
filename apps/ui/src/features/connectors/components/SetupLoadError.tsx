import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"

type SetupLoadErrorProps = {
  message: string
  onRetry: () => void
}

/**
 * The body of a connector setup dialog when its data did not load: what failed,
 * and a button that tries the load again.
 */
export function SetupLoadError({ message, onRetry }: SetupLoadErrorProps) {
  return (
    <div className="space-y-related">
      <InlineAlert variant="error">{message}</InlineAlert>
      <Button variant="secondary" className="rounded-md" onPress={onRetry}>
        Retry
      </Button>
    </div>
  )
}
