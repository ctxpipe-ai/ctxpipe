import { useQuery } from "@tanstack/react-query"
import { sentrySourceScopeSchema } from "backend/domain/workspace-sources/providers/sentry"

import { SentryMark } from "@/features/connectors/components/SentryMark"
import {
  sentryConnectorKeys,
  fetchSentryProjects,
} from "@/features/connectors/queries/sentry-connector"
import { retryQuery } from "@/lib/api-result"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { SlugScopeEditor } from "./SlugScopeEditor"

/**
 * Select the Sentry projects of a source. ctxpipe syncs the error issues of
 * each project.
 */
export function SentryScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  const query = useQuery({
    queryKey: sentryConnectorKeys.projects(orgSlug, connectionId),
    queryFn: () => fetchSentryProjects(orgSlug, connectionId),
    retry: retryQuery,
  })
  return (
    <SlugScopeEditor
      product="Sentry"
      noun="project"
      description="ctxpipe syncs the error issues of each project from the last 90 days, at most 500."
      emptyHint="the projects of the Sentry organization"
      schema={sentrySourceScopeSchema}
      scopeKey="projects"
      query={query}
      initialScope={initialScope}
      onChange={onChange}
      label={label}
    />
  )
}

/** Sentry source UI: a filtered list of the organization's projects. */
export const sentrySourceUi: SourceProviderUi = {
  Icon: SentryMark,
  ScopeEditor: SentryScopeEditor,
}
