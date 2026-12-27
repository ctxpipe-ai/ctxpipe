import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/** The most projects in one GitLab source. Each one adds requests to a sync. */
export const GITLAB_SOURCE_MAX_PROJECTS = 50

/** The most groups in one GitLab source. */
export const GITLAB_SOURCE_MAX_GROUPS = 20

/**
 * The full path of a GitLab project, for example `acme/platform/web`. A group
 * can have subgroups. Each part is also a path segment of the mirror.
 */
export const gitlabProjectPathSchema = z
  .string()
  .max(255)
  .regex(
    /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/,
    "Use the full path of a GitLab project, for example acme/web",
  )

const gitlabGroupPathSchema = z
  .string()
  .max(255)
  .regex(
    /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/,
    "Use the full path of a GitLab group, for example acme/platform",
  )

const uniquePaths = (path: z.ZodType<string>, what: string, max: number) =>
  z
    .array(path)
    .max(max, `Select at most ${max} GitLab ${what}s`)
    .refine(
      (paths) =>
        new Set(paths.map((item) => item.toLowerCase())).size === paths.length,
      `List each ${what} one time`,
    )

export const gitlabSourceScopeSchema = z
  .strictObject({
    /** The projects whose merged merge requests and issues sync. */
    projects: uniquePaths(
      gitlabProjectPathSchema,
      "project",
      GITLAB_SOURCE_MAX_PROJECTS,
    ).optional(),
    /** The groups whose own epics sync, without those of their subgroups. */
    groups: uniquePaths(
      gitlabGroupPathSchema,
      "group",
      GITLAB_SOURCE_MAX_GROUPS,
    ).optional(),
  })
  .refine(
    ({ projects = [], groups = [] }) => projects.length + groups.length > 0,
    "Select at least one GitLab project or group",
  )

export type GitlabSourceScope = z.infer<typeof gitlabSourceScopeSchema>

/**
 * The GitLab source scope. The code of a project is a plain git source
 * (`sources/git/`), which reads a private project with the token of the
 * connection (ADR-085).
 */
export const gitlabSourceScope: SourceScopeDefinition<
  GitlabSourceScope,
  "gitlab"
> = {
  connectionType: "gitlab",
  syncsContent: true,
  label: "GitLab",
  schema: gitlabSourceScopeSchema,
  summarize: ({ projects = [], groups = [] }) =>
    [
      projects.length
        ? `${projects.length} GitLab project${projects.length === 1 ? "" : "s"}`
        : null,
      groups.length
        ? `epics of ${groups.length} GitLab group${groups.length === 1 ? "" : "s"}`
        : null,
    ]
      .filter(Boolean)
      .join(", "),
}
