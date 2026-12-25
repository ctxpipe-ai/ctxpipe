import { z } from "zod"

import { normalizeWorkspaceRepositoryUrl } from "../../workspaces/slug.js"
import type { SourceScopeDefinition } from "./scope.js"

/**
 * The most repositories in one GitHub entry of `.ctxpipe/sources.yaml` (the
 * `repositories` list). ctxpipe clones and indexes each one. The cap is not for
 * a GitHub source file, because that file holds one repository.
 */
export const GITHUB_SOURCE_MAX_REPOSITORIES = 100

/** One GitHub repository as `owner/name`. */
export const githubRepositoryNameSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/,
    "Use owner/name, for example acme/web",
  )

/** A branch or tag name that git accepts in a fetch. */
const refSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(
    /^(?![-/])(?!.*\.\.)(?!.*\/\/)[^\s~^:?*[\\\p{Cc}]+(?<![./])$/u,
    "Use a branch or tag name",
  )

/**
 * One linked repository: `owner/name`, or a map with an optional `ref`
 * (branch or tag). Without `ref`, ctxpipe reads the default branch.
 */
const repositoryItemSchema = z.union([
  githubRepositoryNameSchema,
  z.strictObject({
    name: githubRepositoryNameSchema,
    ref: refSchema.optional(),
  }),
])

function itemName(item: z.infer<typeof repositoryItemSchema>): string {
  return typeof item === "string" ? item : item.name
}

const repositoryListSchema = z
  .array(repositoryItemSchema)
  .min(1, "Select at least one repository")
  .refine(
    (items) =>
      new Set(items.map((item) => itemName(item).toLowerCase())).size ===
      items.length,
    "Each repository can occur only one time",
  )

export const githubScopeSchema = z.strictObject({
  repositories: repositoryListSchema.max(
    GITHUB_SOURCE_MAX_REPOSITORIES,
    `Select at most ${GITHUB_SOURCE_MAX_REPOSITORIES} repositories`,
  ),
})

/**
 * The GitHub entry scope with no cap on `repositories`. Use it only to read
 * an entry that ctxpipe wrote before the cap (CTX-822), so that the legacy
 * read paths do not drop the repositories of a long entry.
 */
export const githubLegacyScopeSchema = z.strictObject({
  repositories: repositoryListSchema,
})

/** The repositories of a valid GitHub scope, each with its ref or null. */
export function githubScopeRepositories(
  scope: GithubSourceScope,
): Array<{ name: string; ref: string | null }> {
  return scope.repositories.map((item) =>
    typeof item === "string"
      ? { name: item, ref: null }
      : { name: item.name, ref: item.ref ?? null },
  )
}

type GithubSourceScope = z.infer<typeof githubScopeSchema>

/**
 * The GitHub source scope: the repositories linked to the Workspace. ctxpipe
 * clones and indexes them; it does not mirror them as files.
 */
export const githubSourceScope: SourceScopeDefinition<
  Record<string, unknown>,
  "github"
> = {
  connectionType: "github",
  syncsContent: false,
  label: "GitHub",
  schema: githubScopeSchema,
  summarize: (scope) => {
    // A source file row (ADR-050 revision 2026-10-16) has the file scope.
    if (githubFileScopeSchema.safeParse(scope).success)
      return githubFileSourceScope.summarize(scope)
    const count = githubScopeSchema.parse(scope).repositories.length
    return `${count} linked ${count === 1 ? "repository" : "repositories"}`
  },
}

/**
 * The scope of one GitHub source file (ADR-050, revision 2026-10-16): one
 * repository and an optional `ref`. Thus each file holds one pin, and the
 * provenance of a unit is for one repository.
 */
const githubFileScopeSchema = z.strictObject({
  repository: githubRepositoryNameSchema,
  ref: refSchema.optional(),
})

/** The GitHub scope of a source file under `sources/github/`. */
export const githubFileSourceScope: SourceScopeDefinition<
  Record<string, unknown>,
  "github"
> = {
  connectionType: "github",
  syncsContent: false,
  label: "GitHub",
  schema: githubFileScopeSchema,
  summarize: (scope) => {
    const { repository, ref } = githubFileScopeSchema.parse(scope)
    return ref ? `${repository} (${ref})` : repository
  },
}

/**
 * The repositories of a GitHub scope of either form: a source file (one
 * `repository`) or a `.ctxpipe/sources.yaml` entry (`repositories`). A scope
 * that does not parse gives none.
 */
export function githubSourceScopeRepositories(
  scope: unknown,
): Array<{ name: string; ref: string | null }> {
  const file = githubFileScopeSchema.safeParse(scope)
  if (file.success)
    return [{ name: file.data.repository, ref: file.data.ref ?? null }]
  const entry = githubScopeSchema.safeParse(scope)
  return entry.success ? githubScopeRepositories(entry.data) : []
}

/**
 * The normalized repository URLs of a GitHub source or target. A source of
 * another provider, or a scope that does not parse, gives none.
 */
export function githubRepositoryUrls(source: {
  provider: string | null
  scope: unknown
}): string[] {
  if (source.provider !== "github") return []
  return githubSourceScopeRepositories(source.scope).map(({ name }) =>
    normalizeWorkspaceRepositoryUrl(`https://github.com/${name}`),
  )
}
