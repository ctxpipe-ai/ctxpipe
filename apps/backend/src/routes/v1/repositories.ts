import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi"

import type { AppEnv } from "../../app/env.js"
import { formatUnknownError } from "../../db/transientDbRetry.js"
import {
  createOrGetRepository,
  deriveRepositoryIndexingStatus,
  getRepository,
  listRepositories,
  type RepositoryWithSearch,
} from "../../models/repositories.js"
import { isRepositoryOverSourceLimit } from "../../models/workspace-sources.js"
import { applyAttribution } from "../../observability/attribution.js"
import { getLogger } from "../../observability/logger.js"
import { enqueueRepositoryDeletionWorkflow } from "../../openworkflow/enqueue-repository-deletion.js"
import { enqueueRepositoryIngestionWorkflow } from "../../openworkflow/enqueue-repository-ingestion.js"
import {
  PlainGitUrlError,
  plainGitRefusalReason,
  resolvePlainGitRemote,
} from "../../services/git/plain-git-remote.js"

/**
 * The reason why ctxpipe does not read `gitUrl`, or null (CTX-815). With no
 * GitHub token, codesearch reads a repository as a plain git source, so
 * each URL must obey the plain git rules of the deployment mode, also the
 * DNS rule. The reason always states the protocol rule.
 */
async function refusedRepositoryUrl(gitUrl: string): Promise<string | null> {
  try {
    await resolvePlainGitRemote(gitUrl)
    return null
  } catch (error) {
    if (!(error instanceof PlainGitUrlError)) throw error
    return plainGitRefusalReason(error)
  }
}

/** Why the ingestion of a repository was not admitted. */
async function notAdmittedReason(repository: {
  id: string
  orgId: string
}): Promise<string> {
  return (await isRepositoryOverSourceLimit({
    orgId: repository.orgId,
    repositoryId: repository.id,
  }))
    ? "The plan of the organization has no room for the source of this repository. Remove a source, or ask an owner or admin to open Billing in the organization settings."
    : "Repository is being deleted"
}

const CreateRepositoryRequestSchema = z
  .object({
    gitUrl: z.string().url(),
    name: z.string().min(1),
  })
  .openapi("CreateRepositoryRequest")
const ErrorResponseSchema = z
  .object({ error: z.string() })
  .openapi("ErrorResponse")
const RepositoryIndexingStatusSchema = z.enum([
  "queued",
  "running",
  "ready",
  "failed",
  "unindexing",
  "complete_with_issues",
])

const RepositorySchema = z
  .object({
    id: z.string(),
    orgId: z.string(),
    zoektRepoId: z.number(),
    name: z.string(),
    gitUrl: z.string(),
    indexReady: z.boolean(),
    indexingStatus: RepositoryIndexingStatusSchema,
    indexingError: z.string().nullable(),
    indexingFailedAt: z.string().datetime().nullable(),
    indexingReason: z.string().nullable(),
    indexingStep: z.number().int().nullable(),
    indexingStepTotal: z.number().int().nullable(),
    indexingStepKey: z.string().nullable(),
    lastIngestedHash: z.string().nullable(),
    lastIngestedAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Repository")

const ListRepositoriesResponseSchema = z
  .object({
    items: z.array(RepositorySchema),
  })
  .openapi("ListRepositoriesResponse")

const listRepositoriesRoute = createRoute({
  method: "get",
  path: "/",
  responses: {
    200: {
      content: {
        "application/json": {
          schema: ListRepositoriesResponseSchema,
        },
      },
      description: "List repositories for the current org",
    },
    401: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unauthorized",
    },
  },
})

const GetRepositoryParamsSchema = z
  .object({ id: z.string() })
  .openapi("GetRepositoryParams")

const getRepositoryRoute = createRoute({
  method: "get",
  path: "/{id}",
  request: {
    params: GetRepositoryParamsSchema,
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: RepositorySchema,
        },
      },
      description: "Repository details",
    },
    401: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unauthorized",
    },
    404: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Not found",
    },
  },
})

const createRepositoryRoute = createRoute({
  method: "post",
  path: "/",
  request: {
    body: {
      content: {
        "application/json": {
          schema: CreateRepositoryRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: RepositorySchema,
        },
      },
      description: "Existing repository",
    },
    201: {
      content: {
        "application/json": {
          schema: RepositorySchema,
        },
      },
      description: "Repository created",
    },
    400: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "ctxpipe does not read this git URL",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Internal server error",
    },
    401: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unauthorized",
    },
    403: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "No active organization",
    },
    409: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description:
        "Repository is being deleted, or its source is over the limit of the plan",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Database not available",
    },
  },
})

const DeleteRepositoryParamsSchema = z
  .object({ id: z.string() })
  .openapi("DeleteRepositoryParams")
const ReindexRepositoryParamsSchema = z
  .object({ id: z.string() })
  .openapi("ReindexRepositoryParams")

const deleteRepositoryRoute = createRoute({
  method: "delete",
  path: "/{id}",
  request: {
    params: DeleteRepositoryParamsSchema,
  },
  responses: {
    202: {
      description: "Repository delete accepted",
    },
    401: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unauthorized",
    },
    404: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Not found",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Internal server error",
    },
  },
})

const reindexRepositoryRoute = createRoute({
  method: "post",
  path: "/{id}/reindex",
  request: {
    params: ReindexRepositoryParamsSchema,
  },
  responses: {
    202: {
      description: "Repository reindex accepted",
    },
    400: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "ctxpipe does not read the git URL of this repository",
    },
    401: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unauthorized",
    },
    404: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Not found",
    },
    409: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description:
        "Repository is being deleted, or its source is over the limit of the plan",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Internal server error",
    },
  },
})

function serializeRepository(repository: RepositoryWithSearch) {
  const indexingStatus = deriveRepositoryIndexingStatus({
    indexReady: repository.indexReady,
    indexingStatus: repository.indexingStatus,
  })

  return {
    ...repository,
    indexingStatus,
    indexingError: repository.indexingError ?? null,
    indexingFailedAt: repository.indexingFailedAt?.toISOString() ?? null,
    indexingReason: repository.indexingReason ?? null,
    indexingStep: repository.indexingStep ?? null,
    indexingStepTotal: repository.indexingStepTotal ?? null,
    indexingStepKey: repository.indexingStepKey ?? null,
    lastIngestedAt: repository.lastIngestedAt?.toISOString() ?? null,
    createdAt: repository.createdAt.toISOString(),
    updatedAt: repository.updatedAt.toISOString(),
  }
}

export const repositoryRoutes = new OpenAPIHono<AppEnv>()
  .openapi(listRepositoriesRoute, async (c) => {
    const user = c.get("user")
    const session = c.get("session")
    if (!user || !session) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const repos = await listRepositories()
    const items = repos.map((r) => serializeRepository(r))
    return c.json({ items }, 200)
  })
  .openapi(getRepositoryRoute, async (c) => {
    const user = c.get("user")
    const session = c.get("session")
    if (!user || !session) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const id = c.req.param("id")
    const repository = await getRepository(id)
    if (!repository) {
      return c.json({ error: "Not found" }, 404)
    }
    applyAttribution({ "ctxpipe.repository.id": repository.id })
    return c.json(serializeRepository(repository), 200)
  })
  .openapi(createRepositoryRoute, async (c) => {
    const user = c.get("user")
    const session = c.get("session")
    if (!user || !session) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const body = c.req.valid("json")
    try {
      const refused = await refusedRepositoryUrl(body.gitUrl)
      if (refused) return c.json({ error: refused }, 400)
      const { repository, created } = await createOrGetRepository({
        name: body.name,
        gitUrl: body.gitUrl,
      })
      applyAttribution({ "ctxpipe.repository.id": repository.id })
      try {
        const admitted = await enqueueRepositoryIngestionWorkflow(
          { repositoryId: repository.id, orgId: repository.orgId },
          {
            error: (error) =>
              getLogger().error(error, {
                step: "repositories.create.enqueue-ingestion",
              }),
          },
        )
        if (!admitted)
          return c.json({ error: await notAdmittedReason(repository) }, 409)
      } catch {
        return c.json(
          {
            error:
              "Repository ingestion admission unavailable; retry this request",
          },
          503,
        )
      }
      return c.json(
        serializeRepository((await getRepository(repository.id)) ?? repository),
        created ? 201 : 200,
      )
    } catch (e) {
      getLogger().error(e instanceof Error ? e : new Error(String(e)), {
        step: "repositories.create",
      })
      return c.json({ error: "Internal server error" }, 500)
    }
  })
  .openapi(reindexRepositoryRoute, async (c) => {
    const user = c.get("user")
    const session = c.get("session")
    if (!user || !session) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const id = c.req.param("id")
    try {
      const repository = await getRepository(id)
      if (!repository) {
        return c.json({ error: "Not found" }, 404)
      }
      applyAttribution({ "ctxpipe.repository.id": repository.id })
      const refused = await refusedRepositoryUrl(repository.gitUrl)
      if (refused) return c.json({ error: refused }, 400)
      const admitted = await enqueueRepositoryIngestionWorkflow(
        {
          repositoryId: repository.id,
          orgId: repository.orgId,
          indexingReason: "manual",
          fullReingest: true,
        },
        {
          error: (err) =>
            getLogger().error(err, {
              step: "repositories.reindex.enqueue",
              repositoryId: id,
            }),
        },
      )
      if (!admitted)
        return c.json({ error: await notAdmittedReason(repository) }, 409)
      return c.body(null, 202)
    } catch (e) {
      getLogger().error(e instanceof Error ? e : new Error(String(e)), {
        step: "repositories.reindex",
        repositoryId: id,
      })
      return c.json({ error: "Internal server error" }, 500)
    }
  })
  .openapi(deleteRepositoryRoute, async (c) => {
    const user = c.get("user")
    const session = c.get("session")
    if (!user || !session) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const id = c.req.param("id")
    try {
      const repository = await getRepository(id)
      if (!repository) {
        return c.json({ error: "Not found" }, 404)
      }
      applyAttribution({ "ctxpipe.repository.id": repository.id })
      const result = await enqueueRepositoryDeletionWorkflow(
        {
          repositoryId: id,
          orgId: repository.orgId,
        },
        {
          error: (err) =>
            getLogger().error(err, {
              step: "repositories.delete.enqueue-deletion",
              repositoryId: id,
            }),
        },
      )
      if (!result) {
        return c.json({ error: "Not found" }, 404)
      }
      return c.body(null, 202)
    } catch (e) {
      getLogger().error(
        e instanceof Error ? e : new Error(formatUnknownError(e)),
        {
          step: "repositories.delete",
          repositoryId: id,
        },
      )
      return c.json({ error: "Internal server error" }, 500)
    }
  })
