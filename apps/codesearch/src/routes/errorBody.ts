import { z } from "zod"

/** Every "repository is gone" response uses this body. */
export const repositoryNotFoundBody = {
  error: "Repository not found or access denied",
  code: "repository_not_found",
} as const

export const repositoryNotFoundResponse = {
  description: "Repository not found or access denied",
  content: {
    "application/json": {
      schema: z.object({
        error: z.string(),
        code: z.literal("repository_not_found"),
      }),
    },
  },
}

/** A missing path or file inside a live repository has no `code`. */
export const repositoryOrPathNotFoundResponse = {
  description: "Repository, path, or file not found",
  content: {
    "application/json": {
      schema: z.object({
        error: z.string(),
        code: z.literal("repository_not_found").optional(),
      }),
    },
  },
}

/** Zoekt rejected the query syntax. The `error` string may echo the query. */
export const queryRejectedCode = "query_rejected" as const

export const queryRejectedSchema = z.object({
  error: z.string(),
  code: z.literal(queryRejectedCode),
})

/**
 * The 403 body of a route that changes the data of a repository, when the
 * token is not the token of that operation (`isRepositoryOperationToken`).
 * The routes under `/{repoId}/index` get it from one middleware
 * (`indexPhases.ts`).
 */
export const tokenDeniedBody = { error: "Access denied" } as const

export const indexTokenDeniedResponse = {
  description: "Access denied: not the index token of the repository",
  content: {
    "application/json": {
      schema: z.object({ error: z.literal(tokenDeniedBody.error) }),
    },
  },
}
