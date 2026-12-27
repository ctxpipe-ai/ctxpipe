import { IconBrandAzure } from "@tabler/icons-react"
import { useQuery } from "@tanstack/react-query"
import {
  AZURE_DEVOPS_CONTENT,
  type AzureDevOpsSourceScope,
  azureDevOpsSourceScopeSchema,
} from "backend/domain/workspace-sources/providers/azure-devops"
import { useState } from "react"

import { Checkbox } from "@/components/ui/Checkbox"
import { EmptyState } from "@/components/ui/EmptyState"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { SearchField } from "@/components/ui/SearchField"
import { Select, SelectItem } from "@/components/ui/Select"
import { useSkeletonHold } from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import {
  azureDevOpsConnectorKeys,
  fetchAzureDevOpsOrganizations,
  fetchAzureDevOpsProjects,
} from "@/features/connectors/queries/azure-devops-connector"
import { retryQuery } from "@/lib/api-result"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { ScopeLimitAlert } from "./ScopeLimitAlert"
import { ScopeListSkeleton } from "./ScopeListSkeleton"

type SelectedProject = AzureDevOpsSourceScope["projects"][number]

const CONTENT_LABEL = { "work-items": "Work items", wiki: "Wiki" } as const

/**
 * Select the Azure DevOps projects of a source: one organization, its
 * projects, and work items, the wiki, or both of each project.
 */
export function AzureDevOpsScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  const [scope, setScope] = useState<{
    organization: string | null
    projects: SelectedProject[]
  }>(() => {
    const initial = azureDevOpsSourceScopeSchema.safeParse(initialScope)
    return initial.success ? initial.data : { organization: null, projects: [] }
  })
  const [filter, setFilter] = useState("")
  const organizationsQuery = useQuery({
    queryKey: azureDevOpsConnectorKeys.organizations(orgSlug, connectionId),
    queryFn: () => fetchAzureDevOpsOrganizations(orgSlug, connectionId),
    retry: retryQuery,
  })
  const found = organizationsQuery.data ?? []
  const organization =
    scope.organization ?? (found.length === 1 ? (found[0] ?? null) : null)
  const projectsQuery = useQuery({
    queryKey: azureDevOpsConnectorKeys.projects(
      orgSlug,
      connectionId,
      organization ?? "",
    ),
    queryFn: () =>
      fetchAzureDevOpsProjects(orgSlug, connectionId, organization ?? ""),
    enabled: organization !== null,
    retry: retryQuery,
  })
  const loadingOrganizations = useSkeletonHold(organizationsQuery.isPending)
  const loadingProjects = useSkeletonHold(
    organization !== null && projectsQuery.isPending,
  )
  const { projects: selected } = scope
  const update = (next: {
    organization: string | null
    projects: SelectedProject[]
  }) => {
    setScope(next)
    const parsed = azureDevOpsSourceScopeSchema.safeParse(next)
    onChange(parsed.success ? parsed.data : null)
  }
  const updateProjects = (projects: SelectedProject[]) =>
    update({ organization, projects })
  // An organization that the account cannot open now stays, so the user sees
  // what the source has.
  const organizations = [
    ...(organization && !found.includes(organization) ? [organization] : []),
    ...found,
  ]
  const catalog = projectsQuery.data ?? []
  const needle = filter.trim().toLowerCase()
  const isSelected = (id: string) =>
    selected.some((project) => project.id === id)
  // A selected project stays in the list, so the user can always clear it.
  const listed = [
    ...selected.filter(({ id }) => !catalog.some((item) => item.id === id)),
    ...catalog.filter(
      ({ id, name }) => isSelected(id) || name.toLowerCase().includes(needle),
    ),
  ]
  const heading = label
    ? `Azure DevOps projects for ${label}`
    : "Azure DevOps projects"
  const error = organizationsQuery.error ?? projectsQuery.error

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock
        size="step"
        title={heading}
        description="ctxpipe copies the work items with their comments, and the wiki pages. Everyone in the Workspace can read them, and git keeps every version."
      />
      {loadingOrganizations ? (
        <ScopeListSkeleton label="Loading Azure DevOps organizations" />
      ) : organizations.length ? (
        <Select
          label="Organization"
          placeholder="Select an organization"
          selectedKey={organization}
          onSelectionChange={(key) => {
            if (key === organization) return
            setFilter("")
            // A source has the projects of one organization.
            update({ organization: String(key), projects: [] })
          }}
        >
          {organizations.map((name) => (
            <SelectItem key={name} id={name}>
              {name}
            </SelectItem>
          ))}
        </Select>
      ) : error ? null : (
        <EmptyState
          align="start"
          size="step"
          title="No Azure DevOps organizations found"
          description="The connected account is not a member of an organization that uses its Microsoft Entra tenant. Ask an administrator of the organization to add the account."
        />
      )}
      {organization ? (
        <>
          {loadingProjects || catalog.length ? (
            <SearchField
              aria-label={`Filter Azure DevOps projects for ${label ?? "this source"}`}
              placeholder="Filter projects"
              value={filter}
              onChange={setFilter}
            />
          ) : null}
          {loadingProjects || listed.length || !error ? (
            <div className="max-h-[min(280px,calc(var(--visual-viewport-height)*0.4))] min-h-0 overflow-auto rounded-md border border-border p-3">
              {loadingProjects ? (
                <ScopeListSkeleton label="Loading Azure DevOps projects" />
              ) : listed.length ? (
                <ul
                  aria-label="Azure DevOps projects"
                  className="flex flex-col gap-2"
                >
                  {listed.map(({ id, name }) => (
                    <ProjectRow
                      key={id}
                      name={name}
                      project={selected.find((project) => project.id === id)}
                      onChange={(include) => {
                        if (!include)
                          updateProjects(
                            selected.filter((project) => project.id !== id),
                          )
                        else if (isSelected(id))
                          updateProjects(
                            selected.map((project) =>
                              project.id === id
                                ? { ...project, include }
                                : project,
                            ),
                          )
                        else
                          updateProjects([
                            ...selected,
                            {
                              id,
                              // It names the folder, and the schema has a cap.
                              name: name.trim().slice(0, 64).trim(),
                              include,
                            },
                          ])
                      }}
                    />
                  ))}
                </ul>
              ) : (
                <p className="type-body text-muted-foreground">
                  {catalog.length
                    ? "No projects match the filter."
                    : "The connected account cannot open a project of this organization. Give it access in Azure DevOps, or select another organization."}
                </p>
              )}
            </div>
          ) : null}
        </>
      ) : null}
      {error ? (
        <InlineAlert variant="error">
          {error instanceof Error
            ? error.message
            : "Could not load the Azure DevOps projects. Try again."}
        </InlineAlert>
      ) : catalog.length > 0 && selected.length === 0 ? (
        <p className="type-body text-muted-foreground">
          Select at least one project.
        </p>
      ) : null}
      {selected.some((project) => project.include.length === 0) ? (
        <InlineAlert variant="error">
          Select work items, the wiki, or both for each selected project.
        </InlineAlert>
      ) : null}
      <ScopeLimitAlert schema={azureDevOpsSourceScopeSchema} scope={scope} />
    </section>
  )
}

/** One project of the list. A selected project also shows its content. */
function ProjectRow(props: {
  name: string
  /** Set when the project is selected. */
  project: SelectedProject | undefined
  /** Gives the content of the project, or null when it is not selected. */
  onChange: (include: SelectedProject["include"] | null) => void
}) {
  const { name, project, onChange } = props
  return (
    <li className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <Checkbox
        className="min-w-0"
        isSelected={project !== undefined}
        onChange={(selected) =>
          onChange(selected ? [...AZURE_DEVOPS_CONTENT] : null)
        }
      >
        <span className="min-w-0 truncate">{name}</span>
      </Checkbox>
      {project ? (
        <div className="flex shrink-0 gap-4 pl-6.5 sm:pl-0">
          {AZURE_DEVOPS_CONTENT.map((content) => (
            <Checkbox
              key={content}
              aria-label={`${CONTENT_LABEL[content]} of ${name}`}
              isSelected={project.include.includes(content)}
              onChange={(selected) =>
                onChange(
                  AZURE_DEVOPS_CONTENT.filter((item) =>
                    item === content
                      ? selected
                      : project.include.includes(item),
                  ),
                )
              }
            >
              <span className="text-muted-foreground">
                {CONTENT_LABEL[content]}
              </span>
            </Checkbox>
          ))}
        </div>
      ) : null}
    </li>
  )
}

/** Azure DevOps source UI: the projects of one organization. */
export const azureDevOpsSourceUi: SourceProviderUi = {
  Icon: IconBrandAzure,
  ScopeEditor: AzureDevOpsScopeEditor,
}
