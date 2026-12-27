import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi"
import type { Context } from "hono"
import { RequestError } from "octokit"

import type { AppEnv } from "../../app/env.js"
import { createGithubInstallationProofUrl } from "../../auth/github-installation-proof.js"
import {
  deploymentAppSlug,
  githubAppInstallUrl,
} from "../../auth/github-oauth-urls.js"
import type { Env } from "../../config/env.js"
import { attachGithubInstallation } from "../../domain/github-installation-attach.js"
import type { GitHubInstallationShape } from "../../models/connection-rows.js"
import {
  githubConnectionToShape,
  githubRowHasAppCredentials,
  githubRowHasOwnApp,
} from "../../models/connection-rows.js"
import {
  completeGithubDraftCredentials,
  createDraftGithubConnection,
  createPlaceholderGithubConnection,
  deleteGithubConnectionById,
  getGithubConnectionRow,
  getGithubUserAccessToken,
  githubAppOwnsInstallation,
  isGithubInstallationTokenError,
  listAllReposForInstallation,
  listGithubConnectionRowsForOrg,
  listReposForInstallation,
  MULTIPLE_GITHUB_CONNECTIONS_MESSAGE,
  refreshGithubConnectionAccountSlug,
  resolveGithubInstallationForOrgDetailed,
  searchReposForInstallation,
  updateInstallationOptions,
  userCanAccessInstallation,
} from "../../models/github-installation.js"
import {
  bulkCreateRepositoriesForOrg,
  countRepositoriesForGithubConnection,
  listRepositoriesForGithubConnection,
  pruneGithubConnectionRepositoriesNotInGitUrls,
} from "../../models/repositories.js"
import { getLogger } from "../../observability/logger.js"
import { enqueueRepositoryIngestionWorkflow } from "../../openworkflow/enqueue-repository-ingestion.js"

const ErrorResponseSchema = z
  .object({
    // Legacy client error shape
    error: z.string().optional(),
    code: z.string().optional(),
    // evlog structured error shape (varies by transport)
    statusCode: z.number().optional(),
    message: z.string().optional(),
    why: z.string().optional(),
    /** With `why: github_authorization_required`: where the user authorizes the GitHub App. */
    authorizeUrl: z.string().url().optional(),
    fix: z.string().optional(),
    link: z.string().url().optional(),
    data: z
      .object({
        why: z.string().optional(),
        fix: z.string().optional(),
        link: z.string().url().optional(),
      })
      .optional(),
  })
  .openapi("ErrorResponse")

const RegisterInstallationBodySchema = z
  .object({
    installationId: z.number(),
    /** When completing install for a draft row created via POST .../draft. */
    connectionId: z.string().min(1).optional(),
    /** The Workspace that the user comes back to after `authorizeUrl`. */
    workspaceSlug: z.string().min(1).optional(),
  })
  .openapi("RegisterInstallationBody")

const CreateGithubDraftBodySchema = z
  .object({
    githubAppId: z.string().min(1),
    appSlug: z.string().min(1),
    privateKey: z.string().min(1),
    webhookSecret: z.string().min(1),
  })
  .openapi("CreateGithubDraftBody")

const PatchGithubDraftBodySchema = CreateGithubDraftBodySchema.extend({
  connectionId: z.string().min(1),
}).openapi("PatchGithubDraftBody")

const GithubDraftPlaceholderResponseSchema = z
  .object({
    id: z.string(),
    webhookUrl: z.string().url(),
  })
  .openapi("GithubDraftPlaceholderResponse")

const GitHubInstallationSchema = z
  .object({
    id: z.string(),
    installationId: z.number().nullable(),
    orgId: z.string(),
    appSlug: z.string().nullable().optional(),
    /** The App's install page, where a user changes the repositories of the installation. */
    installUrl: z.string().url().nullable(),
    accountSlug: z.string().nullable(),
    ingestAllRepositories: z.boolean(),
    includeFutureRepos: z.boolean(),
    ingestionRepositoryCount: z.number().int(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("GitHubInstallation")

const GithubConnectorBootstrapResponseSchema = z
  .object({
    publicApiOrigin: z.string().url(),
    suggestedWebhookUrlTemplate: z.string(),
    githubAppConfiguredInEnv: z.boolean(),
    rowsNeedingSecrets: z.number().int(),
    /** When set, one-click install URL for the platform default app (slug from env or `ctxpipe-agent`). */
    hostedDefaultAppInstallUrl: z.string().url().nullable(),
  })
  .openapi("GithubConnectorBootstrap")

function hostedDefaultGithubAppInstallUrl(env: Env): string | null {
  const hasApp =
    Boolean(env.GITHUB_APP_ID?.trim()) &&
    Boolean(env.GITHUB_PRIVATE_KEY?.trim())
  if (!hasApp) return null
  return githubAppInstallUrl(env, deploymentAppSlug(env))
}

async function githubInstallationResponsePayload(
  installation: GitHubInstallationShape,
  env: Env,
) {
  const ingestionRepositoryCount = await countRepositoriesForGithubConnection(
    installation.id,
  )
  return {
    id: installation.id,
    orgId: installation.orgId,
    appSlug: installation.appSlug,
    // An installation of the deployment's App stores no slug.
    installUrl: installation.appSlug
      ? githubAppInstallUrl(env, installation.appSlug)
      : installation.installationId
        ? hostedDefaultGithubAppInstallUrl(env)
        : null,
    installationId: installation.installationId,
    accountSlug: installation.accountSlug,
    ingestAllRepositories: installation.ingestAllRepositories,
    includeFutureRepos: installation.includeFutureRepos,
    createdAt: installation.createdAt.toISOString(),
    updatedAt: installation.updatedAt.toISOString(),
    ingestionRepositoryCount,
  }
}

const GITHUB_INSTALLATION_UNAVAILABLE_MESSAGE =
  "GitHub installation is no longer available. Reconnect GitHub from the Connectors page."

function isGitHubInstallationUnavailableError(e: unknown): boolean {
  return isGithubInstallationTokenError(e)
}

const GitHubRepoItemSchema = z
  .object({
    id: z.number(),
    full_name: z.string(),
    html_url: z.string(),
    clone_url: z.string(),
    name: z.string(),
    default_branch: z.string(),
    created_at: z.string().nullable(),
    pushed_at: z.string().nullable(),
  })
  .openapi("GitHubRepoItem")

const ListInstallationReposQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  per_page: z.coerce.number().int().min(1).max(100).optional().default(30),
  q: z.string().optional(),
})

const ListInstallationReposResponseSchema = z
  .object({
    repositories: z.array(GitHubRepoItemSchema),
    repositorySelection: z.string(),
    manageUrl: z.string().url().nullable(),
    hasMore: z.boolean(),
    totalCount: z.number().optional(),
    warning: z.string().optional(),
  })
  .openapi("ListInstallationReposResponse")

const SelectedRepoSchema = z.object({
  id: z.number().optional(),
  full_name: z.string(),
  name: z.string(),
  clone_url: z.string(),
})

const UpdateInstallationOptionsBodySchema = z
  .object({
    ingestAllRepositories: z.boolean(),
    includeFutureRepos: z.boolean(),
    selectedRepositories: z.array(SelectedRepoSchema).optional(),
  })
  .openapi("UpdateInstallationOptionsBody")

const SavedRepoSchema = z.object({
  name: z.string(),
  gitUrl: z.string(),
})

const GitHubInstallationSetupResponseSchema = z
  .object({
    ingestAllRepositories: z.boolean(),
    includeFutureRepos: z.boolean(),
    savedRepositories: z.array(SavedRepoSchema),
  })
  .openapi("GitHubInstallationSetupResponse")

const GithubConnectionIdQuerySchema = z.object({
  connectionId: z.string().min(1).optional(),
})

const getInstallationSetupRoute = createRoute({
  method: "get",
  path: "/setup",
  request: {
    query: GithubConnectionIdQuerySchema,
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: GitHubInstallationSetupResponseSchema,
        },
      },
      description:
        "Installation settings and previously saved repositories for pre-filling the setup form",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    400: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Multiple installations — pass connectionId",
    },
    404: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "No installation for org",
    },
  },
})

const getInstallationRoute = createRoute({
  method: "get",
  path: "/",
  request: {
    query: GithubConnectionIdQuerySchema,
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: GitHubInstallationSchema,
        },
      },
      description:
        "GitHub installation for the org, or JSON `null` when not installed",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    400: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Multiple installations — pass connectionId",
    },
  },
})

// No write grant: a rebind queues only the system bootstrap commit, not user content.
const registerInstallationRoute = createRoute({
  method: "post",
  path: "/",
  request: {
    body: {
      content: {
        "application/json": {
          schema: RegisterInstallationBodySchema,
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: GitHubInstallationSchema,
        },
      },
      description: "Installation registered or updated",
    },
    403: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description:
        "Not an org admin or owner; the connection's own App does not own the installation (`why: github_installation_not_accessible`); the user must authorize the GitHub App once at `authorizeUrl` to prove access (`why: github_authorization_required`); or the deployment has no GitHub App client to ask (`why: github_authorization_unavailable`)",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    404: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Not found",
    },
    500: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Internal server error",
    },
  },
})

const githubConnectorBootstrapRoute = createRoute({
  method: "get",
  path: "/connector-bootstrap",
  responses: {
    200: {
      content: {
        "application/json": {
          schema: GithubConnectorBootstrapResponseSchema,
        },
      },
      description: "URLs and status for GitHub App / connector setup wizard",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    404: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Not found",
    },
  },
})

const createGithubDraftRoute = createRoute({
  method: "post",
  path: "/draft",
  request: {
    body: {
      content: {
        "application/json": {
          schema: CreateGithubDraftBodySchema,
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: GitHubInstallationSchema,
        },
      },
      description:
        "Draft GitHub connection created (install app next, then POST / with installationId)",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    404: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Not found",
    },
    500: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Internal server error",
    },
  },
})

const createGithubDraftPlaceholderRoute = createRoute({
  method: "post",
  path: "/draft/placeholder",
  responses: {
    200: {
      content: {
        "application/json": {
          schema: GithubDraftPlaceholderResponseSchema,
        },
      },
      description:
        "Reserved connection id and stable webhook URL before saving app credentials",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    404: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Not found",
    },
    500: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Internal server error",
    },
  },
})

const patchGithubDraftRoute = createRoute({
  method: "patch",
  path: "/draft",
  request: {
    body: {
      content: {
        "application/json": {
          schema: PatchGithubDraftBodySchema,
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: GitHubInstallationSchema,
        },
      },
      description:
        "Credentials saved on an existing draft / placeholder connection",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    404: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Not found",
    },
    500: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Internal server error",
    },
  },
})

const GithubConnectorStatusQuerySchema = z.object({
  connectionId: z.string().min(1),
})

const GithubConnectorStatusResponseSchema = z
  .object({
    connectionId: z.string(),
    installationComplete: z.boolean(),
    hasAppCredentials: z.boolean(),
    webhookUrl: z.string().url(),
    githubAppInstallSelectUrl: z.string().url().nullable(),
    suggestedNextStep: z.enum(["save_credentials", "install_app", "complete"]),
  })
  .openapi("GithubConnectorStatus")

const githubConnectorStatusRoute = createRoute({
  method: "get",
  path: "/connector-status",
  request: {
    query: GithubConnectorStatusQuerySchema,
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: GithubConnectorStatusResponseSchema,
        },
      },
      description:
        "Pollable connector setup state for a draft or active GitHub connection",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    404: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unknown GitHub connection",
    },
  },
})

const listInstallationReposRoute = createRoute({
  method: "get",
  path: "/repositories",
  request: {
    query: ListInstallationReposQuerySchema.extend({
      connectionId: z.string().min(1).optional(),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: ListInstallationReposResponseSchema,
        },
      },
      description: "List repos accessible to the org's GitHub App installation",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    404: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "No installation for org",
    },
    400: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Multiple installations — pass connectionId",
    },
    500: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Internal server error",
    },
  },
})

const updateInstallationOptionsRoute = createRoute({
  method: "patch",
  path: "/",
  request: {
    query: GithubConnectionIdQuerySchema,
    body: {
      content: {
        "application/json": {
          schema: UpdateInstallationOptionsBodySchema,
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: GitHubInstallationSchema,
        },
      },
      description: "Installation options updated",
    },
    400: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Multiple installations — pass connectionId",
    },
    403: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Forbidden",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    404: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Not found",
    },
    500: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Internal server error",
    },
  },
})

const deleteInstallationRoute = createRoute({
  method: "delete",
  path: "/",
  request: {
    query: GithubConnectionIdQuerySchema,
  },
  responses: {
    204: {
      description: "GitHub connector removed for this organization",
    },
    400: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Multiple installations — pass connectionId",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    404: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Not found",
    },
  },
})

export const githubInstallationReadRoutes = new OpenAPIHono<AppEnv>()
  .openapi(githubConnectorBootstrapRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Not found" }, 404)
    const env = c.var.env
    const rows = await listGithubConnectionRowsForOrg(orgId)
    let rowsNeedingSecrets = 0
    for (const row of rows) {
      if (!githubRowHasAppCredentials(row, env)) rowsNeedingSecrets += 1
    }
    const publicApiOrigin = env.AUTH_BASE_URL.replace(/\/$/, "")
    return c.json(
      {
        publicApiOrigin,
        suggestedWebhookUrlTemplate: `${publicApiOrigin}/api/v1/webhook/github/<connectionId>`,
        githubAppConfiguredInEnv: Boolean(
          env.GITHUB_APP_ID?.trim() && env.GITHUB_PRIVATE_KEY?.trim(),
        ),
        rowsNeedingSecrets,
        hostedDefaultAppInstallUrl: hostedDefaultGithubAppInstallUrl(env),
      },
      200,
    )
  })
  .openapi(
    getInstallationRoute,
    // `null` body is valid at runtime; OpenAPI schema is the non-null object for codegen.
    (async (c: Context<AppEnv>) => {
      if (!c.get("user") || !c.get("session")) {
        return c.json({ error: "Unauthorized" }, 401)
      }
      const orgId = c.get("orgId")
      if (!orgId) return c.json({ error: "Not found" }, 404)
      const { connectionId } = GithubConnectionIdQuerySchema.parse({
        connectionId: c.req.query("connectionId") ?? undefined,
      })
      const resolved = await resolveGithubInstallationForOrgDetailed(
        orgId,
        connectionId ?? null,
      )
      if (resolved.status === "ambiguous") {
        return c.json({ error: MULTIPLE_GITHUB_CONNECTIONS_MESSAGE }, 400)
      }
      if (resolved.status === "none") {
        return c.json(null, 200)
      }
      const env = c.var.env
      let installation = resolved.installation
      if (!installation.accountSlug) {
        installation =
          (await refreshGithubConnectionAccountSlug(
            orgId,
            installation.id,
            env,
          )) ?? installation
      }
      return c.json(
        await githubInstallationResponsePayload(installation, c.var.env),
        200,
      )
    }) as never,
  )

export const githubInstallationRoutes = new OpenAPIHono<AppEnv>()
  .openapi(getInstallationSetupRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Not found" }, 404)
    const { connectionId } = GithubConnectionIdQuerySchema.parse({
      connectionId: c.req.query("connectionId") ?? undefined,
    })
    const resolved = await resolveGithubInstallationForOrgDetailed(
      orgId,
      connectionId ?? null,
    )
    if (resolved.status === "ambiguous") {
      return c.json({ error: MULTIPLE_GITHUB_CONNECTIONS_MESSAGE }, 400)
    }
    if (resolved.status === "none") {
      return c.json({ error: "No GitHub installation found for this org" }, 404)
    }
    const installation = resolved.installation
    const repos = await listRepositoriesForGithubConnection(installation.id)
    return c.json(
      {
        ingestAllRepositories: installation.ingestAllRepositories,
        includeFutureRepos: installation.includeFutureRepos,
        savedRepositories: repos.map((r) => ({
          name: r.name,
          gitUrl: r.gitUrl,
        })),
      },
      200,
    )
  })
  .openapi(githubConnectorBootstrapRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Not found" }, 404)
    const env = c.var.env
    const rows = await listGithubConnectionRowsForOrg(orgId)
    let rowsNeedingSecrets = 0
    for (const row of rows) {
      if (!githubRowHasAppCredentials(row, env)) rowsNeedingSecrets += 1
    }
    const publicApiOrigin = env.AUTH_BASE_URL.replace(/\/$/, "")
    return c.json(
      {
        publicApiOrigin,
        suggestedWebhookUrlTemplate: `${publicApiOrigin}/api/v1/webhook/github/<connectionId>`,
        githubAppConfiguredInEnv: Boolean(
          env.GITHUB_APP_ID?.trim() && env.GITHUB_PRIVATE_KEY?.trim(),
        ),
        rowsNeedingSecrets,
        hostedDefaultAppInstallUrl: hostedDefaultGithubAppInstallUrl(env),
      },
      200,
    )
  })
  .openapi(createGithubDraftRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Not found" }, 404)
    const body = c.req.valid("json")
    try {
      const installation = await createDraftGithubConnection({
        orgId,
        env: c.var.env,
        githubAppId: body.githubAppId,
        appSlug: body.appSlug,
        privateKey: body.privateKey,
        webhookSecret: body.webhookSecret,
      })
      return c.json(
        await githubInstallationResponsePayload(installation, c.var.env),
        200,
      )
    } catch (e) {
      c.get("log").error(e instanceof Error ? e : new Error(String(e)), {
        step: "github_installation.create_draft",
      })
      return c.json({ error: "Internal server error" }, 500)
    }
  })
  .openapi(createGithubDraftPlaceholderRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Not found" }, 404)
    const env = c.var.env
    try {
      const installation = await createPlaceholderGithubConnection({ orgId })
      const publicApiOrigin = env.AUTH_BASE_URL.replace(/\/$/, "")
      const webhookUrl = `${publicApiOrigin}/api/v1/webhook/github/${installation.id}`
      return c.json({ id: installation.id, webhookUrl }, 200)
    } catch (e) {
      c.get("log").error(e instanceof Error ? e : new Error(String(e)), {
        step: "github_installation.create_draft_placeholder",
      })
      return c.json({ error: "Internal server error" }, 500)
    }
  })
  .openapi(patchGithubDraftRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Not found" }, 404)
    const body = c.req.valid("json")
    try {
      const installation = await completeGithubDraftCredentials({
        orgId,
        connectionId: body.connectionId,
        env: c.var.env,
        githubAppId: body.githubAppId,
        appSlug: body.appSlug,
        privateKey: body.privateKey,
        webhookSecret: body.webhookSecret,
      })
      if (!installation) {
        return c.json({ error: "Unknown GitHub connection" }, 404)
      }
      return c.json(
        await githubInstallationResponsePayload(installation, c.var.env),
        200,
      )
    } catch (e) {
      c.get("log").error(e instanceof Error ? e : new Error(String(e)), {
        step: "github_installation.patch_draft",
      })
      return c.json({ error: "Internal server error" }, 500)
    }
  })
  .openapi(githubConnectorStatusRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Not found" }, 404)
    const { connectionId } = c.req.valid("query")
    const env = c.var.env
    const row = await getGithubConnectionRow(orgId, connectionId)
    if (!row) {
      return c.json({ error: "Unknown GitHub connection" }, 404)
    }
    const shape = githubConnectionToShape(row)
    const hasAppCredentials = githubRowHasAppCredentials(row, env)
    const installationComplete = shape.installationId != null
    const publicApiOrigin = env.AUTH_BASE_URL.replace(/\/$/, "")
    const webhookUrl = `${publicApiOrigin}/api/v1/webhook/github/${connectionId}`
    const slug = shape.appSlug?.trim()
    const githubAppInstallSelectUrl = slug
      ? `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`
      : null
    let suggestedNextStep: "save_credentials" | "install_app" | "complete"
    if (installationComplete) {
      suggestedNextStep = "complete"
    } else if (!hasAppCredentials) {
      suggestedNextStep = "save_credentials"
    } else {
      suggestedNextStep = "install_app"
    }
    return c.json(
      {
        connectionId,
        installationComplete,
        hasAppCredentials,
        webhookUrl,
        githubAppInstallSelectUrl,
        suggestedNextStep,
      },
      200,
    )
  })
  .openapi(registerInstallationRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Not found" }, 404)
    const body = c.req.valid("json")
    try {
      // A connection with its own App credentials proves the installation with
      // that App's key. Any other attach goes through the deployment's App, so
      // the acting user's GitHub account must be able to see the installation.
      const connectionRow = body.connectionId
        ? await getGithubConnectionRow(orgId, body.connectionId)
        : undefined
      if (body.connectionId && !connectionRow) {
        return c.json({ error: "Unknown GitHub connection" }, 404)
      }
      if (connectionRow && githubRowHasOwnApp(connectionRow, c.var.env)) {
        if (
          !(await githubAppOwnsInstallation(
            connectionRow,
            body.installationId,
            c.var.env,
          ))
        ) {
          return c.json(
            {
              error:
                "This connection's GitHub App does not own that installation",
              why: "github_installation_not_accessible",
            },
            403,
          )
        }
      } else {
        // A linked GitHub account that sees the installation is proof enough.
        // Else the user authorizes the App once (CTX-1429): the callback
        // checks the installation with a token that nothing stores.
        const user = c.get("user") as { id: string }
        const githubAccessToken = await getGithubUserAccessToken(user.id)
        let canAccess = false
        if (githubAccessToken) {
          try {
            canAccess = await userCanAccessInstallation(
              githubAccessToken,
              body.installationId,
            )
          } catch (e) {
            // A revoked token, or one GitHub will not list installations for.
            if (
              !(
                e instanceof RequestError &&
                (e.status === 401 || e.status === 403)
              )
            )
              throw e
          }
        }
        if (!canAccess) {
          const authorizeUrl = await createGithubInstallationProofUrl(
            c.var.env,
            {
              orgId,
              orgSlug: c.get("orgSlug") ?? "",
              userId: user.id,
              installationId: body.installationId,
              connectionId: body.connectionId,
              workspaceSlug: body.workspaceSlug,
            },
          )
          if (!authorizeUrl) {
            return c.json(
              {
                error:
                  "This deployment cannot confirm GitHub access. Use your organization's own GitHub App",
                message:
                  "This deployment cannot confirm GitHub access. Use your organization's own GitHub App",
                why: "github_authorization_unavailable",
              },
              403,
            )
          }
          return c.json(
            {
              error: "Authorize the GitHub App to confirm your access",
              message: "Authorize the GitHub App to confirm your access",
              why: "github_authorization_required",
              authorizeUrl,
            },
            403,
          )
        }
      }

      const installation = await attachGithubInstallation({
        orgId,
        installationId: body.installationId,
        connectionId: body.connectionId,
        env: c.var.env,
      })
      if (!installation) {
        return c.json({ error: "Unknown GitHub connection" }, 404)
      }
      return c.json(
        await githubInstallationResponsePayload(installation, c.var.env),
        200,
      )
    } catch (e) {
      if (e instanceof Error && e.name === "EvlogError") {
        throw e
      }
      c.get("log").error(e instanceof Error ? e : new Error(String(e)), {
        step: "github_installation.register",
      })
      return c.json({ error: "Internal server error" }, 500)
    }
  })
  .openapi(listInstallationReposRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Not found" }, 404)
    const query = ListInstallationReposQuerySchema.extend({
      connectionId: z.string().min(1).optional(),
    }).parse({
      page: c.req.query("page"),
      per_page: c.req.query("per_page"),
      q: c.req.query("q"),
      connectionId: c.req.query("connectionId"),
    })
    const resolved = await resolveGithubInstallationForOrgDetailed(
      orgId,
      query.connectionId ?? null,
    )
    if (resolved.status === "ambiguous") {
      return c.json({ error: MULTIPLE_GITHUB_CONNECTIONS_MESSAGE }, 400)
    }
    if (resolved.status === "none") {
      return c.json({ error: "No GitHub installation found for this org" }, 404)
    }
    const installation = resolved.installation
    const env = c.var.env
    if (installation.installationId == null) {
      return c.json(
        {
          repositories: [],
          repositorySelection: "unavailable",
          manageUrl: null,
          hasMore: false,
          warning:
            "GitHub App installation is not linked yet. Finish install from GitHub, then register the installation.",
        },
        200,
      )
    }
    try {
      // Use server-side search when query is provided, otherwise list repos
      if (query.q?.trim()) {
        const result = await searchReposForInstallation(
          orgId,
          installation.id,
          env,
          query.q,
          query.page,
          query.per_page,
        )
        return c.json(
          {
            repositories: result.repositories,
            repositorySelection: result.repositorySelection,
            manageUrl: result.manageUrl,
            hasMore: result.hasMore,
            totalCount: result.totalCount,
          },
          200,
        )
      } else {
        const result = await listReposForInstallation(
          orgId,
          installation.id,
          env,
          query.page,
          query.per_page,
        )
        return c.json(result, 200)
      }
    } catch (e) {
      c.get("log").error(e instanceof Error ? e : new Error(String(e)), {
        step: "github_installation.list_repos",
      })
      if (isGitHubInstallationUnavailableError(e)) {
        return c.json(
          {
            repositories: [],
            repositorySelection: "unavailable",
            manageUrl: null,
            hasMore: false,
            warning: GITHUB_INSTALLATION_UNAVAILABLE_MESSAGE,
          },
          200,
        )
      }
      return c.json(
        {
          error: "Failed to list GitHub repositories for this installation",
        },
        500,
      )
    }
  })
  .openapi(updateInstallationOptionsRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Not found" }, 404)
    const { connectionId: patchConnectionId } =
      GithubConnectionIdQuerySchema.parse({
        connectionId: c.req.query("connectionId") ?? undefined,
      })
    const body = UpdateInstallationOptionsBodySchema.parse(await c.req.json())
    try {
      const resolved = await resolveGithubInstallationForOrgDetailed(
        orgId,
        patchConnectionId ?? null,
      )
      if (resolved.status === "ambiguous") {
        return c.json({ error: MULTIPLE_GITHUB_CONNECTIONS_MESSAGE }, 400)
      }
      if (resolved.status === "none") {
        return c.json(
          { error: "No GitHub installation found for this org" },
          404,
        )
      }

      const selectedRepos = body.selectedRepositories ?? []
      if (!body.ingestAllRepositories && selectedRepos.length === 0) {
        return c.json({ error: "Select at least one repository" }, 400)
      }

      // List first: a GitHub failure must change nothing.
      let reposToSync: { name: string; gitUrl: string }[] | undefined
      if (resolved.installation.installationId != null) {
        // The client sends the selection. Sync only the repositories that
        // GitHub lists for the installation, because the sync binds them to
        // this connection.
        const selectedNames = new Set(
          selectedRepos.map((repo) => repo.full_name.toLowerCase()),
        )
        reposToSync = (
          await listAllReposForInstallation(
            orgId,
            resolved.installation.id,
            c.var.env,
          )
        )
          .filter(
            (repo) =>
              body.ingestAllRepositories ||
              selectedNames.has(repo.full_name.toLowerCase()),
          )
          .map((repo) => ({ name: repo.full_name, gitUrl: repo.clone_url }))
      }

      const installation = await updateInstallationOptions(
        orgId,
        resolved.installation.id,
        {
          ingestAllRepositories: body.ingestAllRepositories,
          includeFutureRepos: body.includeFutureRepos,
        },
      )
      if (!installation) {
        return c.json(
          { error: "No GitHub installation found for this org" },
          404,
        )
      }

      if (!body.ingestAllRepositories) {
        const allowedGitUrls = new Set(selectedRepos.map((r) => r.clone_url))
        await pruneGithubConnectionRepositoriesNotInGitUrls(
          orgId,
          installation.id,
          allowedGitUrls,
        )
      }

      if (reposToSync) {
        const created = await bulkCreateRepositoriesForOrg(orgId, reposToSync, {
          githubConnectionId: installation.id,
        })
        await Promise.all(
          created.map((repo) =>
            enqueueRepositoryIngestionWorkflow(
              { repositoryId: repo.id, orgId: repo.orgId },
              {
                error: (error) =>
                  getLogger().error(error, {
                    step: "github_installation.sync_repositories.enqueue",
                    repositoryId: repo.id,
                  }),
              },
            ),
          ),
        )
      }

      return c.json(
        await githubInstallationResponsePayload(installation, c.var.env),
        200,
      )
    } catch (e) {
      c.get("log").error(e instanceof Error ? e : new Error(String(e)), {
        step: "github_installation.update_options",
      })
      return c.json({ error: "Internal server error" }, 500)
    }
  })
  .openapi(deleteInstallationRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Not found" }, 404)
    const { connectionId } = GithubConnectionIdQuerySchema.parse({
      connectionId: c.req.query("connectionId") ?? undefined,
    })
    const resolved = await resolveGithubInstallationForOrgDetailed(
      orgId,
      connectionId ?? null,
    )
    if (resolved.status === "ambiguous") {
      return c.json({ error: MULTIPLE_GITHUB_CONNECTIONS_MESSAGE }, 400)
    }
    if (resolved.status === "none") {
      return c.json({ error: "No GitHub installation found for this org" }, 404)
    }
    const ok = await deleteGithubConnectionById(orgId, resolved.installation.id)
    if (!ok) {
      return c.json({ error: "No GitHub installation found for this org" }, 404)
    }
    return c.body(null, 204)
  })
