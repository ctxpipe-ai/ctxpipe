import { IconBrandGitlab } from "@tabler/icons-react"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"

/**
 * The merge requests and issues of GitLab do not sync yet, so there is no
 * scope to edit. The code of a project is a plain git source.
 */
function GitlabScopeEditor(_props: SourceScopeEditorProps) {
  return (
    <p className="type-body text-muted-foreground">
      ctxpipe does not sync GitLab merge requests and issues yet. To add the
      code of a project, use Paste URL in Add repositories.
    </p>
  )
}

/** GitLab source UI: an icon, and no editor yet. */
export const gitlabSourceUi: SourceProviderUi = {
  Icon: IconBrandGitlab,
  ScopeEditor: GitlabScopeEditor,
}
