import { useQuery } from "@tanstack/react-query"
import { buildkiteSourceScopeSchema } from "backend/domain/workspace-sources/providers/buildkite"
import { useState } from "react"

import { SearchField } from "@/components/ui/SearchField"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { BuildkiteMark } from "@/features/connectors/components/BuildkiteMark"
import {
  buildkiteConnectorKeys,
  fetchBuildkitePipelines,
} from "@/features/connectors/queries/buildkite-connector"
import { retryQuery } from "@/lib/api-result"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { ScopeCheckboxList } from "./ScopeCheckboxList"
import { ScopeLimitAlert } from "./ScopeLimitAlert"

/**
 * Select the Buildkite pipelines of a source. ctxpipe syncs each pipeline with
 * its latest finished builds.
 */
export function BuildkiteScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  const [selected, setSelected] = useState<string[]>(() => {
    const parsed = buildkiteSourceScopeSchema.safeParse(initialScope)
    return parsed.success ? parsed.data.pipelines : []
  })
  const [filter, setFilter] = useState("")
  const pipelinesQuery = useQuery({
    queryKey: buildkiteConnectorKeys.pipelines(orgSlug, connectionId),
    queryFn: () => fetchBuildkitePipelines(orgSlug, connectionId),
    retry: retryQuery,
  })
  const update = (next: string[]) => {
    setSelected(next)
    const parsed = buildkiteSourceScopeSchema.safeParse({ pipelines: next })
    onChange(parsed.success ? parsed.data : null)
  }
  const heading = label
    ? `Buildkite pipelines for ${label}`
    : "Buildkite pipelines"

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock
        size="step"
        title={heading}
        description="ctxpipe syncs each pipeline with its latest 25 finished builds and the jobs that failed."
      />
      <SearchField
        aria-label={`Filter Buildkite pipelines for ${label ?? "this source"}`}
        placeholder="Filter pipelines"
        value={filter}
        onChange={setFilter}
      />
      <ScopeCheckboxList
        className="max-h-[min(280px,calc(var(--visual-viewport-height)*0.4))]"
        groups={[
          {
            name: "Buildkite pipelines",
            options: (pipelinesQuery.data?.items ?? []).map(
              ({ slug, name }) => ({ id: slug, name, keywords: slug }),
            ),
            value: selected,
            onChange: update,
            empty:
              "No pipelines found. Check the filter, or the organizations of the API access token.",
          },
        ]}
        filter={filter}
        query={pipelinesQuery}
        loadingLabel="Loading Buildkite pipelines"
        errorText="Could not load Buildkite pipelines. Try again."
      />
      {pipelinesQuery.data?.truncated ? (
        <p className="type-body text-muted-foreground">
          The organization has more pipelines than this list shows.
        </p>
      ) : null}
      {/* A failed load shows its error alone: the user cannot select now. */}
      {selected.length === 0 && !pipelinesQuery.isError ? (
        <p className="type-body text-muted-foreground">
          Select at least one pipeline.
        </p>
      ) : null}
      <ScopeLimitAlert
        schema={buildkiteSourceScopeSchema}
        scope={{ pipelines: selected }}
      />
    </section>
  )
}

/** Buildkite source UI: a filtered list of the organization's pipelines. */
export const buildkiteSourceUi: SourceProviderUi = {
  Icon: BuildkiteMark,
  ScopeEditor: BuildkiteScopeEditor,
}
