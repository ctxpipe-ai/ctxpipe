import { useQuery } from "@tanstack/react-query"
import {
  type SnykSourceScope,
  snykSourceScopeSchema,
} from "backend/domain/workspace-sources/providers/snyk"
import { useState } from "react"

import { Checkbox } from "@/components/ui/Checkbox"
import { CheckboxGroup } from "@/components/ui/CheckboxGroup"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { SearchField } from "@/components/ui/SearchField"
import { Select, SelectItem } from "@/components/ui/Select"
import { useSkeletonHold } from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { SnykMark } from "@/features/connectors/components/SnykMark"
import {
  fetchSnykOrganizations,
  fetchSnykProjects,
  snykConnectorKeys,
} from "@/features/connectors/queries/snyk-connector"
import { retryQuery } from "@/lib/api-result"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { ScopeLimitAlert } from "./ScopeLimitAlert"
import { ScopePickerBox } from "./ScopePickerBox"

type SelectedProject = SnykSourceScope["projects"][number]

/**
 * Select the Snyk projects of a source, one Snyk organization at a time.
 * ctxpipe syncs the accepted risks of each project.
 */
export function SnykScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  const [selected, setSelected] = useState<SelectedProject[]>(
    () => snykSourceScopeSchema.safeParse(initialScope).data?.projects ?? [],
  )
  const [picked, setPicked] = useState(selected[0]?.organization)
  const [filter, setFilter] = useState("")
  const organizationsQuery = useQuery({
    queryKey: snykConnectorKeys.organizations(orgSlug, connectionId),
    queryFn: () => fetchSnykOrganizations(orgSlug, connectionId),
    retry: retryQuery,
  })
  const organizations = organizationsQuery.data?.items ?? []
  // The token can lose an organization that a saved project names.
  const organization =
    organizations.find(({ id }) => id === picked)?.id ?? organizations[0]?.id
  const projectsQuery = useQuery({
    queryKey: snykConnectorKeys.projects(
      orgSlug,
      connectionId,
      organization ?? "",
    ),
    queryFn: () => fetchSnykProjects(orgSlug, connectionId, organization ?? ""),
    enabled: Boolean(organization),
    retry: retryQuery,
  })
  const error = organizationsQuery.error ?? projectsQuery.error
  const loading = useSkeletonHold(
    organizationsQuery.isPending ||
      (Boolean(organization) && projectsQuery.isPending),
  )
  // A selected project stays in the list when the filter hides it, when it is
  // in another organization, or when Snyk no longer lists it, so the user can
  // always see and clear it.
  const needle = filter.trim().toLowerCase()
  const projects: SelectedProject[] = organization
    ? (projectsQuery.data?.items ?? []).map((project) => ({
        ...project,
        organization,
      }))
    : []
  const listed = [
    ...selected.filter(({ id }) => !projects.some((item) => item.id === id)),
    ...projects.filter(
      ({ id, name }) =>
        selected.some((item) => item.id === id) ||
        name.toLowerCase().includes(needle),
    ),
  ]
  // A saved project that the loaded lists should have, but do not.
  const isMissing = (item: SelectedProject) =>
    item.organization === organization
      ? projectsQuery.data?.truncated === false &&
        !projects.some(({ id }) => id === item.id)
      : organizationsQuery.data?.truncated === false &&
        !organizations.some(({ id }) => id === item.organization)
  const heading = label ? `Snyk projects for ${label}` : "Snyk projects"

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock
        size="step"
        title={heading}
        description="ctxpipe syncs the risks that people accepted in each project, with the reason and the end date. It does not sync a list of open issues."
      />
      {organizations.length > 1 ? (
        <Select
          label="Snyk organization"
          selectedKey={organization}
          onSelectionChange={(key) => {
            setPicked(String(key))
            setFilter("")
          }}
          items={organizations}
        >
          {({ id, name }) => <SelectItem id={id}>{name}</SelectItem>}
        </Select>
      ) : null}
      <SearchField
        label="Filter projects"
        placeholder="For example package.json"
        value={filter}
        onChange={setFilter}
      />
      {error && !loading ? (
        <InlineAlert variant="error">
          {error instanceof Error
            ? error.message
            : "Could not load Snyk projects. Try again."}
        </InlineAlert>
      ) : null}
      {/* After an error, the user can still clear a selected project. */}
      {error && !loading && selected.length === 0 ? null : (
        <ScopePickerBox loading={loading} loadingLabel="Loading Snyk projects">
          {listed.length === 0 ? (
            <p className="type-body text-muted-foreground">
              No projects found. Check the filter, or the organizations that the
              token can read.
            </p>
          ) : (
            <CheckboxGroup
              aria-label="Snyk projects"
              value={selected.map(({ id }) => id)}
              onChange={(ids) => {
                const next = listed.filter(({ id }) => ids.includes(id))
                setSelected(next)
                const parsed = snykSourceScopeSchema.safeParse({
                  projects: next,
                })
                onChange(parsed.success ? parsed.data : null)
              }}
            >
              {listed.map((item) => (
                <Checkbox key={item.id} value={item.id}>
                  <span className="min-w-0 truncate font-mono text-xs">
                    {item.name}
                  </span>
                  {isMissing(item) ? (
                    <span className="shrink-0 text-xs text-muted-foreground">
                      Not in Snyk for this token
                    </span>
                  ) : null}
                </Checkbox>
              ))}
            </CheckboxGroup>
          )}
        </ScopePickerBox>
      )}
      {projectsQuery.data?.truncated || organizationsQuery.data?.truncated ? (
        <p className="type-body text-muted-foreground">
          Snyk has more items than this list shows. You can add another project
          by its id in the source file.
        </p>
      ) : null}
      {/* A failed load shows its error alone: the user cannot select now. */}
      {selected.length === 0 && !error ? (
        <p className="type-body text-muted-foreground">
          Select at least one project.
        </p>
      ) : null}
      <ScopeLimitAlert
        schema={snykSourceScopeSchema}
        scope={{ projects: selected }}
      />
    </section>
  )
}

/** Snyk source UI: the projects of one Snyk organization at a time. */
export const snykSourceUi: SourceProviderUi = {
  Icon: SnykMark,
  ScopeEditor: SnykScopeEditor,
}
