import { Checkbox } from "@/components/ui/Checkbox"
import { CheckboxGroup } from "@/components/ui/CheckboxGroup"
import { InlineAlert } from "@/components/ui/InlineAlert"
import {
  Skeleton,
  SkeletonText,
  useSkeletonHold,
} from "@/components/ui/Skeleton"

type ScopeOption = {
  id: string
  name: string
  /** More text that the filter finds, for example a slug. */
  keywords?: string
}

type ScopeOptionGroup = {
  /** The accessible name. The list shows it when there is more than one group. */
  name: string
  options: ScopeOption[]
  value: string[]
  onChange: (value: string[]) => void
  /** The name of a selected id that the provider no longer lists. */
  fallbackName?: (id: string) => string
  /** The text when no option matches. */
  empty?: string
}

type ScopeCheckboxListProps = {
  groups: ScopeOptionGroup[]
  filter: string
  /** The load of the options from the provider. */
  query: { isPending: boolean; isError: boolean; error: unknown }
  loadingLabel: string
  errorText: string
  /** The maximum height. */
  className?: string
}

/**
 * The options that match the filter. A selected one stays in the list, also
 * when the provider no longer lists it, so that the user can clear it.
 */
function listed(group: ScopeOptionGroup, filter: string): ScopeOption[] {
  const needle = filter.trim().toLowerCase()
  const { options, value, fallbackName = (id: string) => id } = group
  return [
    ...value
      .filter((id) => !options.some((option) => option.id === id))
      .map((id) => ({ id, name: fallbackName(id) })),
    ...options.filter(
      (option) =>
        value.includes(option.id) ||
        `${option.name}\n${option.keywords ?? ""}`
          .toLowerCase()
          .includes(needle),
    ),
  ]
}

/** Keep the order of the selection, then add the new picks at the end. */
const merged = (current: string[], picked: string[]) => [
  ...current.filter((id) => picked.includes(id)),
  ...picked.filter((id) => !current.includes(id)),
]

/**
 * The filtered list of checkboxes in a scope editor, for example the projects of
 * a Jira source. It has one or more groups, and shows the load and its error.
 */
export function ScopeCheckboxList({
  groups,
  filter,
  query,
  loadingLabel,
  errorText,
  className = "max-h-[min(320px,calc(var(--visual-viewport-height)*0.45))]",
}: ScopeCheckboxListProps) {
  const loading = useSkeletonHold(query.isPending)
  if (!loading && query.isError)
    return (
      <InlineAlert variant="error">
        {query.error instanceof Error ? query.error.message : errorText}
      </InlineAlert>
    )
  return (
    <div
      className={`${className} min-h-0 overflow-auto rounded-md border border-border p-3`}
    >
      {loading ? (
        <div className="flex flex-col gap-2" aria-busy>
          <span className="sr-only">{loadingLabel}</span>
          {[0, 1, 2].map((row) => (
            <div key={row} className="flex h-5 items-center gap-2">
              <Skeleton className="size-4.5 shrink-0" />
              <SkeletonText
                className="min-w-0 flex-1 text-sm"
                boneClassName="h-3.5 w-48"
              />
            </div>
          ))}
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {groups.map((group) => {
            const options = listed(group, filter)
            return (
              <CheckboxGroup
                key={group.name}
                {...(groups.length > 1
                  ? { label: group.name }
                  : { "aria-label": group.name })}
                value={group.value}
                onChange={(picked) =>
                  group.onChange(merged(group.value, picked))
                }
              >
                {options.length ? (
                  options.map((option) => (
                    <Checkbox key={option.id} value={option.id}>
                      <span className="min-w-0 truncate">{option.name}</span>
                    </Checkbox>
                  ))
                ) : (
                  <p className="type-body text-muted-foreground">
                    {group.empty ?? "None found."}
                  </p>
                )}
              </CheckboxGroup>
            )
          })}
        </div>
      )}
    </div>
  )
}
