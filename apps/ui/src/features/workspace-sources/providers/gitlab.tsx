import { IconBrandGitlab } from "@tabler/icons-react"
import {
  GITLAB_SOURCE_MAX_PROJECTS,
  gitlabSourceScopeSchema,
} from "backend/domain/workspace-sources/providers/gitlab"

import {
  fetchGitlabCatalog,
  gitlabConnectorKeys,
} from "@/features/connectors/queries/gitlab-connector"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { CatalogScopeEditor } from "./CatalogScopeEditor"

const byPath = (path: string) => ({ id: path, name: path })

/**
 * Select the projects whose merge requests and issues sync, and the groups
 * whose epics sync. The code of a project is a git source.
 */
export function GitlabScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  return (
    <CatalogScopeEditor
      initialScope={initialScope}
      onChange={onChange}
      label={label}
      heading="GitLab projects and groups"
      items="projects and groups"
      description={`A project syncs its 200 newest merged merge requests and 200 newest issues, with their comments. A group syncs its own epics. Confidential issues and internal notes stay in GitLab. Select at most ${GITLAB_SOURCE_MAX_PROJECTS} projects.`}
      emptyHint="Select at least one project or group."
      schema={gitlabSourceScopeSchema}
      groups={[
        { key: "projects", name: "Projects", fallback: (path) => path },
        { key: "groups", name: "Groups (epics)", fallback: (path) => path },
      ]}
      queryKey={gitlabConnectorKeys.catalog(orgSlug, connectionId)}
      queryFn={async () => {
        const catalog = await fetchGitlabCatalog(orgSlug, connectionId)
        return {
          projects: catalog.projects.map(byPath),
          groups: catalog.groups.map(byPath),
        }
      }}
    />
  )
}

/** GitLab source UI: the projects and groups of the mirror. */
export const gitlabSourceUi: SourceProviderUi = {
  Icon: IconBrandGitlab,
  ScopeEditor: GitlabScopeEditor,
}
