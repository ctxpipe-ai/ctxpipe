import { useQuery } from "@tanstack/react-query"
import { type ReactNode, useState } from "react"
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
import { retryQuery } from "@/lib/api-result"

import type { SourceScopeEditorProps } from "../source-provider-ui"
import { ScopeLimitAlert } from "./ScopeLimitAlert"

type Option = { id: string; name: string }

/**
 * The listed options: each selected id (named from the catalog, or by its
 * id when the provider no longer lists it), then the catalog items that match
 * the filter. A selected item stays in the list, so the user can clear it.
 */
function listed(
  catalog: Option[],
  selected: string[],
  needle: string,
  fallback: (id: string) => string,
): Option[] {
  return [
    ...selected
      .filter((id) => !catalog.some((option) => option.id === id))
      .map((id) => ({ id, name: fallback(id) })),
    ...catalog.filter(
      (option) =>
        selected.includes(option.id) ||
        option.name.toLowerCase().includes(needle),
    ),
  ]
}

type CatalogScopeEditorProps<Key extends string> = Pick<
  SourceScopeEditorProps,
  "initialScope" | "onChange" | "label"
> & {
  /** What the user selects, for example "Plain Help Centers and labels". */
  heading: string
  /** The same with no provider name, for the filter. */
  items: string
  description: ReactNode
  /** The hint while nothing is selected. */
  emptyHint: string
  schema: z.ZodType<Partial<Record<Key, string[]>>>
  /** One checkbox group for each list of the scope. */
  groups: ReadonlyArray<{
    key: Key
    name: string
    /** The name of a selected id that the provider no longer lists. */
    fallback: (id: string) => string
  }>
  queryKey: readonly unknown[]
  queryFn: () => Promise<Record<Key, Option[]>>
}

/** Select items of a connection in one or more lists, with one filter. */
export function CatalogScopeEditor<Key extends string>(
  props: CatalogScopeEditorProps<Key>,
) {
  const { groups, heading, items, label, onChange, schema } = props
  const [selected, setSelected] = useState<Partial<Record<Key, string[]>>>(
    () => schema.safeParse(props.initialScope).data ?? {},
  )
  const [filter, setFilter] = useState("")
  const catalogQuery = useQuery({
    queryKey: props.queryKey,
    queryFn: props.queryFn,
    retry: retryQuery,
  })
  const loading = useSkeletonHold(catalogQuery.isPending)
  const needle = filter.trim().toLowerCase()
  const data = catalogQuery.data
  const select = (key: Key, picked: string[]) => {
    const current = selected[key] ?? []
    const next: Partial<Record<Key, string[]>> = {
      ...selected,
      // Keep the order of the selection, then add new picks at the end.
      [key]: [
        ...current.filter((id) => picked.includes(id)),
        ...picked.filter((id) => !current.includes(id)),
      ],
    }
    // The source file has no empty list.
    if (!next[key]?.length) delete next[key]
    setSelected(next)
    const parsed = schema.safeParse(next)
    onChange(parsed.success ? parsed.data : null)
  }
  const title = label ? `${heading} for ${label}` : heading

  return (
    <section aria-label={title} className="flex flex-col gap-related">
      <TitleBlock size="step" title={title} description={props.description} />
      <SearchField
        aria-label={`Filter ${heading} for ${label ?? "this source"}`}
        placeholder={`Filter ${items}`}
        value={filter}
        onChange={setFilter}
      />
      {!loading && (catalogQuery.isError || !data) ? (
        <InlineAlert variant="error">
          {catalogQuery.error instanceof Error
            ? catalogQuery.error.message
            : `Could not load ${heading}. Try again.`}
        </InlineAlert>
      ) : (
        <div className="max-h-[min(320px,calc(var(--visual-viewport-height)*0.45))] min-h-0 overflow-auto rounded-md border border-border p-3">
          {loading || !data ? (
            <div className="flex flex-col gap-2" aria-busy>
              <span className="sr-only">Loading {heading}</span>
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
                const value = selected[group.key] ?? []
                const options = listed(
                  data[group.key],
                  value,
                  needle,
                  group.fallback,
                )
                return (
                  <CheckboxGroup
                    key={group.key}
                    label={group.name}
                    value={value}
                    onChange={(picked) => select(group.key, picked)}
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
      {/* A failed load shows its error alone: the user cannot select now. */}
      {groups.every((group) => !selected[group.key]?.length) &&
      !catalogQuery.isError ? (
        <p className="type-body text-muted-foreground">{props.emptyHint}</p>
      ) : null}
      <ScopeLimitAlert schema={schema} scope={selected} />
    </section>
  )
}
