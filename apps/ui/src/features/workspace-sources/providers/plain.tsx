import { useQuery } from "@tanstack/react-query"
import { plainSourceScopeSchema } from "backend/domain/workspace-sources/providers/plain"
import { useState } from "react"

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
import { CatalogScopePicker } from "./CatalogScopePicker"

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

  return (
    <CatalogScopePicker
      heading={
        label
          ? `Plain Help Centers and labels for ${label}`
          : "Plain Help Centers and labels"
      }
      description="A Help Center syncs all its published articles. A label syncs its 100 newest threads, with their messages and internal notes. Thread messages can hold personal data, and git keeps every version."
      items="Plain Help Centers and labels"
      shortItems="Help Centers and labels"
      label={label}
      query={catalogQuery}
      groups={[
        {
          name: "Help Centers",
          catalog: catalogQuery.data?.helpCenters ?? [],
          value: helpCenters,
          onChange: (value) => update({ helpCenters: value, labels }),
          fallback: (id) => `Help Center ${id}`,
        },
        {
          name: "Thread labels",
          catalog: catalogQuery.data?.labels ?? [],
          value: labels,
          onChange: (value) => update({ helpCenters, labels: value }),
          fallback: (id) => `Label ${id}`,
        },
      ]}
      emptyHint="Select at least one Help Center or label."
      schema={plainSourceScopeSchema}
      scope={{ helpCenters, labels }}
    />
  )
}

/** Plain source UI: Help Centers and thread labels. */
export const plainSourceUi: SourceProviderUi = {
  Icon: PlainMark,
  ScopeEditor: PlainScopeEditor,
}
