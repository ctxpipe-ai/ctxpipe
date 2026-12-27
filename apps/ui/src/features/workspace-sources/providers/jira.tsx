import { IconBrandJira } from "@tabler/icons-react"
import { useQuery } from "@tanstack/react-query"
import { jiraSourceScopeSchema } from "backend/domain/workspace-sources/providers/jira"
import { useState } from "react"

import { Checkbox } from "@/components/ui/Checkbox"
import { CheckboxGroup } from "@/components/ui/CheckboxGroup"
import {
  Disclosure,
  DisclosureHeader,
  DisclosurePanel,
} from "@/components/ui/Disclosure"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { SearchField } from "@/components/ui/SearchField"
import {
  Skeleton,
  SkeletonText,
  useSkeletonHold,
} from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import {
  fetchJiraCatalog,
  jiraConnectorKeys,
} from "@/features/connectors/queries/jira-connector"
import { retryQuery } from "@/lib/api-result"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { ScopeLimitAlert } from "./ScopeLimitAlert"

type Option = { id: string; name: string }

/**
 * The options that match the filter. A selected one stays in the list, also
 * when Jira no longer lists it, so that the user can clear it.
 */
function listed(catalog: Option[], selected: string[], filter: string) {
  const needle = filter.trim().toLowerCase()
  return [
    ...selected
      .filter((id) => !catalog.some((option) => option.id === id))
      .map((id) => ({ id, name: id })),
    ...catalog.filter(
      (option) =>
        selected.includes(option.id) ||
        option.name.toLowerCase().includes(needle),
    ),
  ]
}

/** Keep the order of the selection, then add the new picks at the end. */
const merge = (current: string[], picked: string[]) => [
  ...current.filter((id) => picked.includes(id)),
  ...picked.filter((id) => !current.includes(id)),
]

/**
 * Select the Jira projects of a source, and the custom fields that its issue
 * files show. A custom field is off until the user selects it.
 */
export function JiraScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  const initial = jiraSourceScopeSchema.safeParse(initialScope).data
  const [projects, setProjects] = useState<string[]>(initial?.projects ?? [])
  const [customFields, setCustomFields] = useState<string[]>(
    initial?.customFields ?? [],
  )
  const [filter, setFilter] = useState("")
  const [fieldFilter, setFieldFilter] = useState("")
  const catalog = useQuery({
    queryKey: jiraConnectorKeys.catalog(orgSlug, connectionId),
    queryFn: () => fetchJiraCatalog(orgSlug, connectionId),
    retry: retryQuery,
  })
  const loading = useSkeletonHold(catalog.isPending)
  const scopeOf = (nextProjects: string[], nextFields: string[]) => ({
    projects: nextProjects,
    ...(nextFields.length ? { customFields: nextFields } : {}),
  })
  const update = (nextProjects: string[], nextFields: string[]) => {
    setProjects(nextProjects)
    setCustomFields(nextFields)
    onChange(
      jiraSourceScopeSchema.safeParse(scopeOf(nextProjects, nextFields)).data ??
        null,
    )
  }
  const heading = label ? `Jira projects for ${label}` : "Jira projects"
  const projectOptions = listed(
    (catalog.data?.projects ?? []).map(({ key, name }) => ({
      id: key,
      name: `${name} (${key})`,
    })),
    projects,
    filter,
  )
  const fieldOptions = listed(
    catalog.data?.customFields ?? [],
    customFields,
    fieldFilter,
  )

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock
        size="step"
        title={heading}
        description="A project syncs its 10,000 newest issues, with their comments and attachments. Issues with a security level, restricted comments, and service projects stay out. Issue text can hold personal data, and git keeps every version."
      />
      <SearchField
        aria-label={`Filter Jira projects for ${label ?? "this source"}`}
        placeholder="Filter projects"
        value={filter}
        onChange={setFilter}
      />
      <div className="max-h-[min(320px,calc(var(--visual-viewport-height)*0.45))] min-h-0 overflow-auto rounded-md border border-border p-3">
        {loading ? (
          <div className="flex flex-col gap-2" aria-busy>
            <span className="sr-only">Loading Jira projects</span>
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
        ) : catalog.isError ? (
          <InlineAlert variant="error">
            {catalog.error instanceof Error
              ? catalog.error.message
              : "Could not load the Jira projects. Try again."}
          </InlineAlert>
        ) : (
          <CheckboxGroup
            aria-label="Projects"
            value={projects}
            onChange={(picked) => update(merge(projects, picked), customFields)}
          >
            {projectOptions.length ? (
              projectOptions.map((option) => (
                <Checkbox key={option.id} value={option.id}>
                  <span className="min-w-0 truncate">{option.name}</span>
                </Checkbox>
              ))
            ) : (
              <p className="type-body text-muted-foreground">
                {filter ? "No project matches." : "The app sees no project."}
              </p>
            )}
          </CheckboxGroup>
        )}
      </div>
      {catalog.data ? (
        <Disclosure
          defaultExpanded={customFields.length > 0}
          className="-mx-2 min-w-0"
        >
          <DisclosureHeader>Custom fields (optional)</DisclosureHeader>
          <DisclosurePanel className="px-2">
            <div className="flex flex-col gap-related">
              <SearchField
                aria-label={`Filter Jira custom fields for ${label ?? "this source"}`}
                placeholder="Filter custom fields"
                value={fieldFilter}
                onChange={setFieldFilter}
              />
              <div className="max-h-48 min-h-0 overflow-auto rounded-md border border-border p-3">
                <CheckboxGroup
                  aria-label="Custom fields"
                  value={customFields}
                  onChange={(picked) =>
                    update(projects, merge(customFields, picked))
                  }
                >
                  {fieldOptions.length ? (
                    fieldOptions.map((option) => (
                      <Checkbox key={option.id} value={option.id}>
                        <span className="min-w-0 truncate">{option.name}</span>
                      </Checkbox>
                    ))
                  ) : (
                    <p className="type-body text-muted-foreground">
                      None found.
                    </p>
                  )}
                </CheckboxGroup>
              </div>
            </div>
          </DisclosurePanel>
        </Disclosure>
      ) : null}
      {/* A failed load shows its error alone: the user cannot select now. */}
      {projects.length === 0 && !catalog.isError ? (
        <p className="type-body text-muted-foreground">
          Select at least one project.
        </p>
      ) : null}
      <ScopeLimitAlert
        schema={jiraSourceScopeSchema}
        scope={scopeOf(projects, customFields)}
      />
    </section>
  )
}

/** Jira source UI: projects and custom fields. */
export const jiraSourceUi: SourceProviderUi = {
  Icon: IconBrandJira,
  ScopeEditor: JiraScopeEditor,
}
