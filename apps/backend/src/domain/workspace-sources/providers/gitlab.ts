import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/** The most projects in one GitLab source. */
export const GITLAB_SOURCE_MAX_PROJECTS = 50

/**
 * The full path of a GitLab project, for example `acme/platform/web`. A group
 * can have subgroups. Each part is also a path segment of the mirror.
 */
const gitlabProjectPathSchema = z
  .string()
  .max(255)
  .regex(
    /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/,
    "Use the full path of a GitLab project, for example acme/web",
  )

export const gitlabSourceScopeSchema = z.strictObject({
  /** The projects whose merge requests and issues sync. */
  projects: z
    .array(gitlabProjectPathSchema)
    .min(1, "Select at least one GitLab project")
    .max(
      GITLAB_SOURCE_MAX_PROJECTS,
      `Select at most ${GITLAB_SOURCE_MAX_PROJECTS} GitLab projects`,
    )
    .refine(
      (paths) =>
        new Set(paths.map((path) => path.toLowerCase())).size === paths.length,
      "List each project one time",
    ),
})

type GitlabSourceScope = z.infer<typeof gitlabSourceScopeSchema>

/**
 * The GitLab source scope: the projects whose merge requests and issues
 * sync. The code of a project is a plain git source (`sources/git/`), which
 * reads a private project with the token of the connection (ADR-085).
 */
export const gitlabSourceScope: SourceScopeDefinition<
  GitlabSourceScope,
  "gitlab"
> = {
  connectionType: "gitlab",
  syncsContent: false,
  label: "GitLab",
  schema: gitlabSourceScopeSchema,
  summarize: ({ projects }) =>
    `${projects.length} GitLab project${projects.length === 1 ? "" : "s"}`,
}
