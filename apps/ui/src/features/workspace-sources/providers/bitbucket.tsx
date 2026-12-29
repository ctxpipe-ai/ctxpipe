import { IconBrandBitbucket } from "@tabler/icons-react"
import {
  BITBUCKET_SOURCE_MAX_REPOSITORIES,
  bitbucketSourceScopeSchema,
} from "backend/domain/workspace-sources/providers/bitbucket"

import {
  bitbucketConnectorKeys,
  fetchBitbucketCatalog,
} from "@/features/connectors/queries/bitbucket-connector"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { CatalogScopeEditor } from "./CatalogScopeEditor"

/**
 * Select the repositories whose pull requests sync. The code of a repository
 * is a git source.
 */
export function BitbucketScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  return (
    <CatalogScopeEditor
      initialScope={initialScope}
      onChange={onChange}
      label={label}
      heading="Bitbucket repositories"
      items="repositories"
      description={`A repository syncs its 200 newest merged and declined pull requests, with their comments, and each later one. Open pull requests stay in Bitbucket. Many repositories take some hours, because Bitbucket limits the requests. Select at most ${BITBUCKET_SOURCE_MAX_REPOSITORIES} repositories.`}
      emptyHint="Select at least one repository."
      schema={bitbucketSourceScopeSchema}
      groups={[
        { key: "repositories", name: "Repositories", fallback: (name) => name },
      ]}
      queryKey={bitbucketConnectorKeys.catalog(orgSlug, connectionId)}
      queryFn={async () => {
        const { repositories } = await fetchBitbucketCatalog(
          orgSlug,
          connectionId,
        )
        return {
          repositories: repositories.map((name) => ({ id: name, name })),
        }
      }}
    />
  )
}

/** Bitbucket source UI: the repositories of the pull request mirror. */
export const bitbucketSourceUi: SourceProviderUi = {
  Icon: IconBrandBitbucket,
  ScopeEditor: BitbucketScopeEditor,
}
