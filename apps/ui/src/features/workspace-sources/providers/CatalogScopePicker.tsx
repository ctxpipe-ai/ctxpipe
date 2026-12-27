import type { ReactNode } from "react"
import { useState } from "react"
import type { z } from "zod"

import { Checkbox } from "@/components/ui/Checkbox"
import { CheckboxGroup } from "@/components/ui/CheckboxGroup"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { SearchField } from "@/components/ui/SearchField"
import {
  Skeleton,
  SkeletonText,
  useSkeletonHold,
} from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"

import { ScopeLimitAlert } from "./ScopeLimitAlert"

type Option = { id: string; name: string }

type Group = {
  name: string
  /** The items that the provider lists. */
  catalog: Option[]
  value: string[]
  onChange: (value: string[]) => void
  /** The name of a selected item that the provider no longer lists. */
  fallback: (id: string) => string
}

/**
 * The listed options: each selected id (named from the catalog, or by its
 * id when the provider no longer lists it), then the catalog items that match
 * the filter. A selected item stays in the list, so the user can clear it.
 */
function listed({ catalog, value, fallback }: Group, needle: string): Option[] {
  return [
    ...value
      .filter((id) => !catalog.some((option) => option.id === id))
      .map((id) => ({ id, name: fallback(id) })),
    ...catalog.filter(
      (option) =>
        value.includes(option.id) || option.name.toLowerCase().includes(needle),
    ),
  ]
}

/**
 * The scope picker of a provider whose catalog is some flat lists that load
 * together (Plain, Datadog): one filter over a checkbox group for each list.
 * Use it in a scope editor that needs no search on the server.
 */
export function CatalogScopePicker(props: {
  heading: string
  description: string
  /** The name of the items, for example "Plain Help Centers and labels". */
  items: string
  /** The items without the provider, for the placeholder of the filter. */
  shortItems: string
  /** The part of the filter label that tells two editors apart. */
  label: string | undefined
  query: { isPending: boolean; isError: boolean; error: unknown }
  groups: Group[]
  /** Shown while nothing is selected. */
  emptyHint: string
  note?: ReactNode
  schema: z.ZodType
  scope: unknown
}) {
  const { heading, items, query, groups } = props
  const [filter, setFilter] = useState("")
  const loading = useSkeletonHold(query.isPending)
  const needle = filter.trim().toLowerCase()
  const empty = groups.every((group) => group.value.length === 0)

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock size="step" title={heading} description={props.description} />
      <SearchField
        aria-label={`Filter ${items} for ${props.label ?? "this source"}`}
        placeholder={`Filter ${props.shortItems}`}
        value={filter}
        onChange={setFilter}
      />
      {query.isError && !loading ? (
        <InlineAlert variant="error">
          {query.error instanceof Error
            ? query.error.message
            : `Could not load ${items}. Try again.`}
        </InlineAlert>
      ) : (
        <div className="max-h-[min(320px,calc(var(--visual-viewport-height)*0.45))] min-h-0 overflow-auto rounded-md border border-border p-3">
          {loading ? (
            <div className="flex flex-col gap-2" aria-busy>
              <span className="sr-only">Loading {items}</span>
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
                const options = listed(group, needle)
                return (
                  <CheckboxGroup
                    key={group.name}
                    label={group.name}
                    value={group.value}
                    // Keep the order of the selection, then add new picks.
                    onChange={(picked) =>
                      group.onChange([
                        ...group.value.filter((id) => picked.includes(id)),
                        ...picked.filter((id) => !group.value.includes(id)),
                      ])
                    }
                  >
                    {options.length ? (
                      options.map((option) => (
                        <Checkbox key={option.id} value={option.id}>
                          <span className="min-w-0 truncate">
                            {option.name}
                          </span>
                        </Checkbox>
                      ))
                    ) : (
                      <p className="type-body text-muted-foreground">
                        None found.
                      </p>
                    )}
                  </CheckboxGroup>
                )
              })}
            </div>
          )}
        </div>
      )}
      {props.note}
      {/* A failed load shows its error alone: the user cannot select now. */}
      {empty && !query.isError ? (
        <p className="type-body text-muted-foreground">{props.emptyHint}</p>
      ) : null}
      <ScopeLimitAlert schema={props.schema} scope={props.scope} />
    </section>
  )
}
