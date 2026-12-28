import { IconBrandJira } from "@tabler/icons-react"
import { useQuery } from "@tanstack/react-query"
import { jiraSourceScopeSchema } from "backend/domain/workspace-sources/providers/jira"
import { useState } from "react"

import {
  Disclosure,
  DisclosureHeader,
  DisclosurePanel,
} from "@/components/ui/Disclosure"
import { SearchField } from "@/components/ui/SearchField"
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
import { ScopeCheckboxList } from "./ScopeCheckboxList"
import { ScopeLimitAlert } from "./ScopeLimitAlert"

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
  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock
        size="step"
        title={heading}
        description="A project syncs its issues, with their comments and attachments. Issues with a security level, restricted comments, and service projects stay out. Issue text can hold personal data, and git keeps every version."
      />
      <SearchField
        aria-label={`Filter Jira projects for ${label ?? "this source"}`}
        placeholder="Filter projects"
        value={filter}
        onChange={setFilter}
      />
      <ScopeCheckboxList
        groups={[
          {
            name: "Projects",
            options: (catalog.data?.projects ?? []).map(({ key, name }) => ({
              id: key,
              name: `${name} (${key})`,
            })),
            value: projects,
            onChange: (picked) => update(picked, customFields),
            empty: filter ? "No project matches." : "The app sees no project.",
          },
        ]}
        filter={filter}
        query={catalog}
        loadingLabel="Loading Jira projects"
        errorText="Could not load the Jira projects. Try again."
      />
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
              <ScopeCheckboxList
                className="max-h-48"
                groups={[
                  {
                    name: "Custom fields",
                    options: catalog.data.customFields,
                    value: customFields,
                    onChange: (picked) => update(projects, picked),
                  },
                ]}
                filter={fieldFilter}
                query={catalog}
                loadingLabel="Loading Jira custom fields"
                errorText="Could not load the Jira custom fields. Try again."
              />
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
