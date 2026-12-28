import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/** The most repositories in one Bitbucket source. */
export const BITBUCKET_SOURCE_MAX_REPOSITORIES = 50

/**
 * The full name of a Bitbucket repository: `<workspace>/<repository>`, for
 * example `acme/web`. Each part is also a path segment of the mirror and of an
 * API request, so a part of dots only is refused.
 */
export const bitbucketRepositorySchema = z
  .string()
  .max(200)
  .regex(
    /^[A-Za-z0-9_-]+\/(?!\.+$)(?!.*\.git$)[A-Za-z0-9_.-]+$/i,
    "Use the workspace and the repository of Bitbucket, for example acme/web",
  )

export const bitbucketSourceScopeSchema = z.strictObject({
  /** The repositories whose merged and declined pull requests sync. */
  repositories: z
    .array(bitbucketRepositorySchema)
    .min(1, "Select at least one Bitbucket repository")
    .max(
      BITBUCKET_SOURCE_MAX_REPOSITORIES,
      `Select at most ${BITBUCKET_SOURCE_MAX_REPOSITORIES} Bitbucket repositories`,
    )
    .refine(
      (names) =>
        new Set(names.map((name) => name.toLowerCase())).size === names.length,
      "List each repository one time",
    ),
})

export type BitbucketSourceScope = z.infer<typeof bitbucketSourceScopeSchema>

/**
 * The Bitbucket source scope. The code of a repository is a plain git source
 * (`sources/git/`), which reads a private repository with the token of the
 * connection (ADR-095).
 */
export const bitbucketSourceScope: SourceScopeDefinition<
  BitbucketSourceScope,
  "bitbucket"
> = {
  connectionType: "bitbucket",
  syncsContent: true,
  label: "Bitbucket",
  schema: bitbucketSourceScopeSchema,
  summarize: ({ repositories }) =>
    `pull requests of ${repositories.length} Bitbucket ${repositories.length === 1 ? "repository" : "repositories"}`,
}
