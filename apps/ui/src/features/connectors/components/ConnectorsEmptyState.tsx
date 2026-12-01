import { Button } from "@/components/ui/Button"
import { EmptyState } from "@/components/ui/EmptyState"

type ConnectorsEmptyStateProps = {
  onAddConnection: () => void
  /** True when the page says why no connection can start now. */
  isDisabled?: boolean
}

/**
 * The Connectors page of an org that has no connection yet: a title, one
 * sentence and the "Add connection" button. Use it only when the list is
 * empty. When the list has connections, the page shows a `ConnectorListItem`
 * for each one.
 */
export function ConnectorsEmptyState({
  onAddConnection,
  isDisabled,
}: ConnectorsEmptyStateProps) {
  return (
    <EmptyState
      className="min-h-[40vh] justify-center"
      title="No connections yet"
      description="Add a connection to bring docs, wikis and repositories into ctxpipe."
      actions={
        <Button
          variant="primary"
          isDisabled={isDisabled}
          onPress={onAddConnection}
        >
          Add connection
        </Button>
      }
    />
  )
}
