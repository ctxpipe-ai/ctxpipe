import { useQuery } from "@tanstack/react-query"
import { sentrySourceScopeSchema } from "backend/domain/workspace-sources/providers/sentry"
import { useState } from "react"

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
import { ScopeLimitAlert } from "./ScopeLimitAlert"

/**
 * Select the Sentry projects of a source. ctxpipe syncs the error issues of
 * each project.
 */
export function SentryScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  const [selected, setSelected] = useState<string[]>(() => {
    const parsed = sentrySourceScopeSchema.safeParse(initialScope)
    return parsed.success ? parsed.data.projects : []
  })
  const [filter, setFilter] = useState("")
  const projectsQuery = useQuery({
    queryKey: sentryConnectorKeys.projects(orgSlug, connectionId),
    queryFn: () => fetchSentryProjects(orgSlug, connectionId),
    retry: retryQuery,
  })
  const loading = useSkeletonHold(projectsQuery.isPending)
  const projects = projectsQuery.data?.items ?? []
  // A selected project stays in the list when the filter hides it, or when
  // Sentry no longer lists it, so the user can always see and clear it.
  const needle = filter.trim().toLowerCase()
  const listed = [
    ...selected
      .filter((slug) => !projects.some((project) => project.slug === slug))
      .map((slug) => ({ slug, name: slug })),
    ...projects.filter(
      (project) =>
        selected.includes(project.slug) ||
        project.name.toLowerCase().includes(needle) ||
        project.slug.includes(needle),
    ),
  ]
  const update = (next: string[]) => {
    setSelected(next)
    const parsed = sentrySourceScopeSchema.safeParse({ projects: next })
    onChange(parsed.success ? parsed.data : null)
  }
  const heading = label ? `Sentry projects for ${label}` : "Sentry projects"

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock
        size="step"
        title={heading}
        description="ctxpipe syncs the error issues of each project from the last 90 days, at most 500."
      />
      <SearchField
        aria-label={`Filter Sentry projects for ${label ?? "this source"}`}
        placeholder="Filter projects"
        value={filter}
        onChange={setFilter}
      />
      <div className="max-h-[min(280px,calc(var(--visual-viewport-height)*0.4))] min-h-0 overflow-auto rounded-md border border-border p-3">
        {loading ? (
          <div className="flex flex-col gap-2" aria-busy>
            <span className="sr-only">Loading Sentry projects</span>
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
        ) : projectsQuery.isError ? (
          <InlineAlert variant="error">
            {projectsQuery.error instanceof Error
              ? projectsQuery.error.message
              : "Could not load Sentry projects. Try again."}
          </InlineAlert>
        ) : listed.length === 0 ? (
          <p className="type-body text-muted-foreground">
            No projects found. Check the filter, or the projects of the Sentry
            organization.
          </p>
        ) : (
          <CheckboxGroup
            aria-label="Sentry projects"
            value={selected}
            onChange={(slugs) =>
              // Keep the order of the selection, then add new picks at the end.
              update([
                ...selected.filter((slug) => slugs.includes(slug)),
                ...slugs.filter((slug) => !selected.includes(slug)),
              ])
            }
          >
            {listed.map((project) => (
              <Checkbox key={project.slug} value={project.slug}>
                <span className="min-w-0 truncate">{project.name}</span>
              </Checkbox>
            ))}
          </CheckboxGroup>
        )}
      </div>
      {projectsQuery.data?.truncated ? (
        <p className="type-body text-muted-foreground">
          The organization has more projects than this list shows.
        </p>
      ) : null}
      {/* A failed load shows its error alone: the user cannot select now. */}
      {selected.length === 0 && !projectsQuery.isError ? (
        <p className="type-body text-muted-foreground">
          Select at least one project.
        </p>
      ) : null}
      <ScopeLimitAlert
        schema={sentrySourceScopeSchema}
        scope={{ projects: selected }}
      />
    </section>
  )
}

/** Sentry source UI: a filtered list of the organization's projects. */
export const sentrySourceUi: SourceProviderUi = {
  Icon: SentryMark,
  ScopeEditor: SentryScopeEditor,
}
