import { useQuery } from "@tanstack/react-query"
import { buildkiteSourceScopeSchema } from "backend/domain/workspace-sources/providers/buildkite"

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
import { SlugScopeEditor } from "./SlugScopeEditor"

/**
 * Select the Buildkite pipelines of a source. ctxpipe syncs each pipeline with
 * its latest finished builds.
 */
export function BuildkiteScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  const query = useQuery({
    queryKey: buildkiteConnectorKeys.pipelines(orgSlug, connectionId),
    queryFn: () => fetchBuildkitePipelines(orgSlug, connectionId),
    retry: retryQuery,
  })
  return (
    <SlugScopeEditor
      product="Buildkite"
      noun="pipeline"
      description="ctxpipe syncs each pipeline with its latest 25 finished builds and the jobs that failed."
      emptyHint="the organizations of the API access token"
      schema={buildkiteSourceScopeSchema}
      scopeKey="pipelines"
      query={query}
      initialScope={initialScope}
      onChange={onChange}
      label={label}
    />
  )
}

/** Buildkite source UI: a filtered list of the organization's pipelines. */
export const buildkiteSourceUi: SourceProviderUi = {
  Icon: BuildkiteMark,
  ScopeEditor: BuildkiteScopeEditor,
}
