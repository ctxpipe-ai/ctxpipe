import type { UseQueryResult } from "@tanstack/react-query"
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

import type { SourceScopeEditorProps } from "../source-provider-ui"
import { ScopeLimitAlert } from "./ScopeLimitAlert"

type SlugScopeEditorProps<Key extends string> = Pick<
  SourceScopeEditorProps,
  "initialScope" | "onChange" | "label"
> & {
  /** The product name, for example `Buildkite`. */
  product: string
  /** What the user selects, for example `pipeline`. The plural adds an `s`. */
  noun: string
  description: string
  /** What to check when the list is empty, after "Check the filter, or". */
  emptyHint: string
  /** The scope schema, and its one key: the list of slugs. */
  schema: z.ZodType<Record<Key, string[]>>
  scopeKey: Key
  query: UseQueryResult<
    { items: Array<{ slug: string; name: string }>; truncated: boolean },
    unknown
  >
}

/**
 * Select the items of a source from a filtered list, for a provider whose
 * scope is one list of slugs (Buildkite pipelines, Sentry projects).
 */
export function SlugScopeEditor<Key extends string>({
  product,
  noun,
  description,
  emptyHint,
  schema,
  scopeKey,
  query,
  initialScope,
  onChange,
  label,
}: SlugScopeEditorProps<Key>) {
  const [selected, setSelected] = useState<string[]>(() => {
    const parsed = schema.safeParse(initialScope)
    return parsed.success ? parsed.data[scopeKey] : []
  })
  const [filter, setFilter] = useState("")
  const loading = useSkeletonHold(query.isPending)
  const items = query.data?.items ?? []
  // A selected item stays in the list when the filter hides it, or when the
  // provider no longer lists it, so the user can always see and clear it.
  const needle = filter.trim().toLowerCase()
  const listed = [
    ...selected
      .filter((slug) => !items.some((item) => item.slug === slug))
      .map((slug) => ({ slug, name: slug })),
    ...items.filter(
      (item) =>
        selected.includes(item.slug) ||
        item.name.toLowerCase().includes(needle) ||
        item.slug.includes(needle),
    ),
  ]
  const update = (next: string[]) => {
    setSelected(next)
    const parsed = schema.safeParse({ [scopeKey]: next })
    onChange(parsed.success ? parsed.data : null)
  }
  const name = `${product} ${noun}s`
  const heading = label ? `${name} for ${label}` : name

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock size="step" title={heading} description={description} />
      <SearchField
        aria-label={`Filter ${name} for ${label ?? "this source"}`}
        placeholder={`Filter ${noun}s`}
        value={filter}
        onChange={setFilter}
      />
      <div className="max-h-[min(280px,calc(var(--visual-viewport-height)*0.4))] min-h-0 overflow-auto rounded-md border border-border p-3">
        {loading ? (
          <div className="flex flex-col gap-2" aria-busy>
            <span className="sr-only">Loading {name}</span>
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
        ) : query.isError ? (
          <InlineAlert variant="error">
            {query.error instanceof Error
              ? query.error.message
              : `Could not load ${name}. Try again.`}
          </InlineAlert>
        ) : listed.length === 0 ? (
          <p className="type-body text-muted-foreground">
            No {noun}s found. Check the filter, or {emptyHint}.
          </p>
        ) : (
          <CheckboxGroup
            aria-label={name}
            value={selected}
            onChange={(slugs) =>
              // Keep the order of the selection, then add new picks at the end.
              update([
                ...selected.filter((slug) => slugs.includes(slug)),
                ...slugs.filter((slug) => !selected.includes(slug)),
              ])
            }
          >
            {listed.map((item) => (
              <Checkbox key={item.slug} value={item.slug}>
                <span className="min-w-0 truncate">{item.name}</span>
              </Checkbox>
            ))}
          </CheckboxGroup>
        )}
      </div>
      {query.data?.truncated ? (
        <p className="type-body text-muted-foreground">
          The organization has more {noun}s than this list shows.
        </p>
      ) : null}
      {/* After a failed load, or with no item, the user cannot select now. */}
      {selected.length === 0 &&
      !query.isError &&
      query.data?.items.length !== 0 ? (
        <p className="type-body text-muted-foreground">
          Select at least one {noun}.
        </p>
      ) : null}
      <ScopeLimitAlert schema={schema} scope={{ [scopeKey]: selected }} />
    </section>
  )
}
