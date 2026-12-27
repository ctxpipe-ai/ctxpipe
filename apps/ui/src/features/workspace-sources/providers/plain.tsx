import { plainSourceScopeSchema } from "backend/domain/workspace-sources/providers/plain"

import { PlainMark } from "@/features/connectors/components/PlainMark"
import {
  fetchPlainCatalog,
  plainConnectorKeys,
} from "@/features/connectors/queries/plain-connector"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { CatalogScopeEditor } from "./CatalogScopeEditor"

/**
 * Select the Help Centers and thread labels of a source. A Help Center
 * syncs all its published articles; a label syncs its newest threads with
 * their messages and notes.
 */
export function PlainScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  return (
    <CatalogScopeEditor
      initialScope={initialScope}
      onChange={onChange}
      label={label}
      heading="Plain Help Centers and labels"
      items="Help Centers and labels"
      description="A Help Center syncs all its published articles. A label syncs its 100 newest threads, with their messages and internal notes. Thread messages can hold personal data, and git keeps every version."
      emptyHint="Select at least one Help Center or label."
      schema={plainSourceScopeSchema}
      groups={[
        {
          key: "helpCenters",
          name: "Help Centers",
          fallback: (id) => `Help Center ${id}`,
        },
        {
          key: "labels",
          name: "Thread labels",
          fallback: (id) => `Label ${id}`,
        },
      ]}
      queryKey={plainConnectorKeys.catalog(orgSlug, connectionId)}
      queryFn={() => fetchPlainCatalog(orgSlug, connectionId)}
    />
  )
}

/** Plain source UI: Help Centers and thread labels. */
export const plainSourceUi: SourceProviderUi = {
  Icon: PlainMark,
  ScopeEditor: PlainScopeEditor,
}
