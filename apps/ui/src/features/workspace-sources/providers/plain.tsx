import { useQuery } from "@tanstack/react-query"
import { plainSourceScopeSchema } from "backend/domain/workspace-sources/providers/plain"
import { useState } from "react"

import { SearchField } from "@/components/ui/SearchField"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { PlainMark } from "@/features/connectors/components/PlainMark"
import {
  fetchPlainCatalog,
  plainConnectorKeys,
} from "@/features/connectors/queries/plain-connector"
import { retryQuery } from "@/lib/api-result"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { ScopeCheckboxList } from "./ScopeCheckboxList"
import { ScopeLimitAlert } from "./ScopeLimitAlert"

/**
 * Select the Help Centers and thread labels of a source. A Help Center
 * syncs all its published articles; a label syncs its newest threads with
 * their messages and notes.
 */
export function PlainScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  const initial = plainSourceScopeSchema.safeParse(initialScope)
  const [helpCenters, setHelpCenters] = useState<string[]>(
    initial.success ? (initial.data.helpCenters ?? []) : [],
  )
  const [labels, setLabels] = useState<string[]>(
    initial.success ? (initial.data.labels ?? []) : [],
  )
  const [filter, setFilter] = useState("")
  const catalogQuery = useQuery({
    queryKey: plainConnectorKeys.catalog(orgSlug, connectionId),
    queryFn: () => fetchPlainCatalog(orgSlug, connectionId),
    retry: retryQuery,
  })
  const update = (next: { helpCenters: string[]; labels: string[] }) => {
    setHelpCenters(next.helpCenters)
    setLabels(next.labels)
    const parsed = plainSourceScopeSchema.safeParse({
      ...(next.helpCenters.length ? { helpCenters: next.helpCenters } : {}),
      ...(next.labels.length ? { labels: next.labels } : {}),
    })
    onChange(parsed.success ? parsed.data : null)
  }
  const heading = label
    ? `Plain Help Centers and labels for ${label}`
    : "Plain Help Centers and labels"

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock
        size="step"
        title={heading}
        description="A Help Center syncs all its published articles. A label syncs its 100 newest threads, with their messages and internal notes. Thread messages can hold personal data, and git keeps every version."
      />
      <SearchField
        aria-label={`Filter Plain Help Centers and labels for ${label ?? "this source"}`}
        placeholder="Filter Help Centers and labels"
        value={filter}
        onChange={setFilter}
      />
      <ScopeCheckboxList
        groups={[
          {
            name: "Help Centers",
            options: catalogQuery.data?.helpCenters ?? [],
            value: helpCenters,
            onChange: (picked) => update({ helpCenters: picked, labels }),
            fallbackName: (id) => `Help Center ${id}`,
          },
          {
            name: "Thread labels",
            options: catalogQuery.data?.labels ?? [],
            value: labels,
            onChange: (picked) => update({ helpCenters, labels: picked }),
            fallbackName: (id) => `Label ${id}`,
          },
        ]}
        filter={filter}
        query={catalogQuery}
        loadingLabel="Loading Plain Help Centers and labels"
        errorText="Could not load Plain Help Centers and labels. Try again."
      />
      {/* A failed load shows its error alone: the user cannot select now. */}
      {helpCenters.length + labels.length === 0 && !catalogQuery.isError ? (
        <p className="type-body text-muted-foreground">
          Select at least one Help Center or label.
        </p>
      ) : null}
      <ScopeLimitAlert
        schema={plainSourceScopeSchema}
        scope={{ helpCenters, labels }}
      />
    </section>
  )
}

/** Plain source UI: Help Centers and thread labels. */
export const plainSourceUi: SourceProviderUi = {
  Icon: PlainMark,
  ScopeEditor: PlainScopeEditor,
}
