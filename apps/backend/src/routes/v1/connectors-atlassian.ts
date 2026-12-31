import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi"

import type { AppEnv } from "../../app/env.js"
import { parseEnv } from "../../config/env.js"
import { resolveAtlassianConfluenceApiBaseUrl } from "../../lib/atlassian-api-base-url.js"
import { decryptForgeSecret } from "../../lib/connection-config.js"
import {
  type ForgeProvisionErrorCode,
  userMessageForProvisionError,
} from "../../lib/forge-provision-error-map.js"
import {
  cancelForgeSetupDraft,
  deleteForgeConnectionById,
  deleteForgeInstallationByOrgId,
  type ForgeInstallation,
  hasLinkedAtlassianAccount,
  getPendingForgeInstallationForUserInOtherOrg,
  listConfluenceSpacesByConnectionId,
  patchForgeConnectionTypedConfig,
  resolveForgeInstallationForOrg,
  upsertPendingForgeInstallation,
} from "../../models/atlassian-connector.js"
import {
  getConfluenceSyncTargetWithRepoByConnectionId,
  getConfluenceSyncTargetWithRepoByOrgId,
} from "../../models/confluence-sync-target.js"
import { forgeConnectionIsInstalled } from "../../models/connection-status.js"
import { orgHasAnyGithubConnection } from "../../models/github-installation.js"
import { getLogger, log } from "../../observability/logger.js"
import { enqueueWorkflow } from "../../openworkflow/client.js"
import { forgeProvision } from "../../openworkflow/workflows/forge-provision.js"

const ErrorResponseSchema = z
  .object({
    error: z.string().optional(),
    message: z.string().optional(),
    why: z.string().optional(),
    code: z.string().optional(),
  })
  .openapi("AtlassianConnectorErrorResponse")

const AtlassianStatusSpacePreviewSchema = z
  .object({
    spaceKey: z.string(),
    spaceName: z.string().nullable(),
  })
  .openapi("AtlassianStatusSpacePreview")

const AtlassianStatusSyncTargetPreviewSchema = z
  .object({
    repositoryId: z.string(),
    repositoryName: z.string(),
    branch: z.string(),
  })
  .openapi("AtlassianStatusSyncTargetPreview")

const ConnectionIdQuerySchema = z.object({
  connectionId: z.string().min(1).optional(),
})

const AtlassianStatusResponseSchema = z
  .object({
    isLinked: z.boolean(),
    isInstalled: z.boolean(),
    installationStatus: z.string().nullable(),
    isGithubLinked: z.boolean(),
    selectedSpaceCount: z.number(),
    syncTargetConfigured: z.boolean(),
    /** Phase for Git-backed config gate — draft | awaiting_merge | initial_sync | live */
    setupPhase: z.string(),
    pendingConfigPullUrl: z.string().nullable(),
    pendingConfigPrCreating: z.boolean(),
    syncTarget: AtlassianStatusSyncTargetPreviewSchema.nullable(),
    selectedSpaces: z.array(AtlassianStatusSpacePreviewSchema),
  })
  .openapi("AtlassianConnectorStatusResponse")

const AtlassianInstallationSchema = z
  .object({
    id: z.string(),
    orgId: z.string(),
    cloudId: z.string().nullable(),
    status: z.string(),
    installedByUserId: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("AtlassianInstallation")

const registerAtlassianInstallationRoute = createRoute({
  method: "post",
  path: "/installation",
  request: {
    query: z.object({
      /** "true" when the user opens the Forge install from the setup. */
      installOpened: z.enum(["true"]).optional(),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: AtlassianInstallationSchema,
        },
      },
      description:
        "Pending Confluence/Forge connection created or updated for this org. Linking an Atlassian account is still required for install and later steps; see GET /status.",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    409: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description:
        "User already has a pending Confluence/Forge install intent in another organization",
    },
  },
})

const cancelAtlassianInstallationRoute = createRoute({
  method: "delete",
  path: "/installation",
  request: {
    query: z.object({ connectionId: z.string().min(1) }),
  },
  responses: {
    204: {
      description:
        "The setup is canceled: the empty pending connection is deleted, or it was already gone",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    409: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description:
        "The connection has setup progress or is installed, so it stays listed",
    },
  },
})

const getStatusRoute = createRoute({
  method: "get",
  path: "/status",
  request: {
    query: ConnectionIdQuerySchema,
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: AtlassianStatusResponseSchema,
        },
      },
      description: "Current Atlassian connector setup status for this org",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    404: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unknown `connectionId` for this org",
    },
  },
})

const ConfluenceSpaceInfoSchema = z
  .object({
    id: z.string(),
    key: z.string(),
    name: z.string(),
    type: z.string(),
  })
  .openapi("AtlassianConfluenceSpaceInfo")

const ConfluencePageSummarySchema = z
  .object({
    id: z.string(),
    title: z.string(),
    spaceId: z.string(),
    parentId: z.string().optional(),
  })
  .openapi("AtlassianConfluencePageSummary")

const listAvailableSpacesRoute = createRoute({
  method: "get",
  path: "/available-spaces",
  request: {
    query: ConnectionIdQuerySchema,
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({ items: z.array(ConfluenceSpaceInfoSchema) }),
        },
      },
      description: "List available Confluence spaces for the org installation",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    409: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Forge installation/token not ready",
    },
  },
})

const listSpacePagesRoute = createRoute({
  method: "get",
  path: "/available-spaces/{spaceKey}/pages",
  request: {
    params: z.object({ spaceKey: z.string() }),
    query: z.object({
      parentId: z.string().optional(),
      connectionId: z.string().min(1).optional(),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({ items: z.array(ConfluencePageSummarySchema) }),
        },
      },
      description: "List top-level pages or child pages in a space",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    409: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Forge installation/token not ready",
    },
  },
})

const searchSpacePagesRoute = createRoute({
  method: "get",
  path: "/available-spaces/{spaceKey}/search",
  request: {
    params: z.object({ spaceKey: z.string() }),
    query: z.object({
      q: z.string().optional(),
      connectionId: z.string().min(1).optional(),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({ items: z.array(ConfluencePageSummarySchema) }),
        },
      },
      description: "Search pages within a Confluence space by title",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    409: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Forge installation/token not ready",
    },
  },
})

const deleteAtlassianConnectorRoute = createRoute({
  method: "delete",
  path: "/",
  request: {
    query: ConnectionIdQuerySchema,
  },
  responses: {
    204: {
      description:
        "Atlassian connector removed for this organization (idempotent)",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    404: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unknown `connectionId` for this org",
    },
  },
})

const AtlassianForgeProvisionRequestSchema = z
  .object({
    connectionId: z.string().min(1),
    confluenceSiteHost: z.string().min(1),
    forgeScopedApiToken: z.string().min(1),
    /** Must match the Atlassian account used to create the Forge-scoped API token (FORGE_EMAIL for headless CLI). */
    forgeOperatorEmail: z.string().email(),
    confluenceForgeInstallUrl: z.string().url().optional(),
  })
  .openapi("AtlassianForgeProvisionRequest")

const AtlassianForgeProvisionAcceptedSchema = z
  .object({
    accepted: z.literal(true),
    workflowName: z.string().optional(),
  })
  .openapi("AtlassianForgeProvisionAccepted")

const AtlassianForgeProvisionStatusSchema = z
  .object({
    connectionId: z.string(),
    provisionStatus: z.enum(["idle", "running", "succeeded", "failed"]),
    provisionErrorCode: z.string().nullable(),
    userMessage: z.string().nullable(),
  })
  .openapi("AtlassianForgeProvisionStatus")

const postForgeProvisionRoute = createRoute({
  method: "post",
  path: "/provision",
  request: {
    body: {
      content: {
        "application/json": {
          schema: AtlassianForgeProvisionRequestSchema,
        },
      },
    },
  },
  responses: {
    202: {
      content: {
        "application/json": { schema: AtlassianForgeProvisionAcceptedSchema },
      },
      description: "Provision workflow accepted",
    },
    400: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Invalid request body",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    404: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unknown connection",
    },
  },
})

const getForgeProvisionStatusRoute = createRoute({
  method: "get",
  path: "/provision-status",
  request: { query: z.object({ connectionId: z.string().min(1) }) },
  responses: {
    200: {
      content: {
        "application/json": { schema: AtlassianForgeProvisionStatusSchema },
      },
      description: "Provision status",
    },
    400: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Missing `connectionId`",
    },
    401: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unauthorized",
    },
    404: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unknown connection",
    },
  },
})

type InstalledForgeContext = {
  installation: {
    id: string
    cloudId: string
    atlassianApiBaseUrl: string | null
    appSystemToken: string
  }
}

async function getInstalledForgeContext(
  orgId: string,
  connectionId?: string | null,
): Promise<InstalledForgeContext | undefined> {
  const installation = await resolveForgeInstallationForOrg(orgId, connectionId)
  if (
    !installation ||
    installation.status !== "installed" ||
    !installation.cloudId
  ) {
    return undefined
  }
  if (!installation.appSystemToken) {
    return undefined
  }
  return {
    installation: {
      id: installation.id,
      cloudId: installation.cloudId,
      atlassianApiBaseUrl: installation.atlassianApiBaseUrl,
      appSystemToken: decryptForgeSecret(
        installation.appSystemToken,
        parseEnv(process.env),
      ),
    },
  }
}

async function fetchConfluence<T>(
  installation: { cloudId: string; atlassianApiBaseUrl: string | null },
  token: string,
  path: string,
): Promise<T> {
  const base = resolveAtlassianConfluenceApiBaseUrl(installation)
  const res = await fetch(`${base}${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
    },
  })
  if (!res.ok) {
    throw new Error(`Confluence API request failed (${res.status})`)
  }
  return (await res.json()) as T
}

async function listSpaces(input: {
  installation: { cloudId: string; atlassianApiBaseUrl: string | null }
  token: string
}) {
  const items: Array<{ id: string; key: string; name: string; type: string }> =
    []
  let cursor: string | undefined

  while (true) {
    const params = new URLSearchParams({ limit: "250" })
    if (cursor) params.set("cursor", cursor)
    const data = await fetchConfluence<{
      results: Array<{ id: string; key: string; name: string; type: string }>
      _links?: { next?: string }
    }>(
      input.installation,
      input.token,
      `/wiki/api/v2/spaces?${params.toString()}`,
    )
    items.push(...data.results)
    const next = data._links?.next
    if (!next) break
    cursor =
      new URL(next, "https://dummy.invalid").searchParams.get("cursor") ??
      undefined
    if (!cursor) break
  }

  return items
}

async function getSpaceByKey(input: {
  installation: { cloudId: string; atlassianApiBaseUrl: string | null }
  token: string
  spaceKey: string
}) {
  const data = await fetchConfluence<{
    results: Array<{
      id: string
      key: string
      name: string
      type: string
      homepageId?: string
    }>
  }>(
    input.installation,
    input.token,
    `/wiki/api/v2/spaces?keys=${encodeURIComponent(input.spaceKey)}&limit=250`,
  )
  return data.results.find((space) => space.key === input.spaceKey)
}

async function listTopLevelPages(input: {
  installation: { cloudId: string; atlassianApiBaseUrl: string | null }
  token: string
  spaceId: string
  homepageId?: string
}) {
  if (input.homepageId) {
    return fetchConfluence<{
      results: Array<{
        id: string
        title: string
        spaceId?: string
        parentId?: string
      }>
    }>(
      input.installation,
      input.token,
      `/wiki/api/v2/pages/${input.homepageId}/children?limit=100`,
    )
  }
  return fetchConfluence<{
    results: Array<{
      id: string
      title: string
      spaceId?: string
      parentId?: string
    }>
  }>(
    input.installation,
    input.token,
    `/wiki/api/v2/pages?spaceId=${encodeURIComponent(input.spaceId)}&depth=root&limit=100&status=current`,
  )
}

async function searchPages(input: {
  installation: { cloudId: string; atlassianApiBaseUrl: string | null }
  token: string
  spaceKey: string
  q: string
}) {
  const base = resolveAtlassianConfluenceApiBaseUrl(input.installation)
  const safeQuery = input.q.replace(/"/g, "").replace(/\*/g, "").trim()
  const cql = `type=page AND space.key="${input.spaceKey}" AND title ~ "*${safeQuery}*"`
  const params = new URLSearchParams({
    cql,
    limit: "25",
    expand: "space",
  })
  const res = await fetch(
    `${base}/wiki/rest/api/content/search?${params.toString()}`,
    {
      headers: {
        authorization: `Bearer ${input.token}`,
        accept: "application/json",
      },
    },
  )
  if (!res.ok) {
    throw new Error(`Confluence API request failed (${res.status})`)
  }
  const json = (await res.json()) as {
    results: Array<{ id: string; title: string; space?: { id?: string } }>
  }
  return json.results.map((result) => ({
    id: result.id,
    title: result.title,
    spaceId: result.space?.id ?? "",
  }))
}

const PENDING_INSTALLATION_IN_OTHER_ORG_MESSAGE =
  "You have a pending Confluence setup in another organization. Finish or remove it on the Connectors page of that organization, then try again."

export const atlassianConnectorRoutes = new OpenAPIHono<AppEnv>()
  .openapi(registerAtlassianInstallationRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)

    const user = c.get("user") as { id: string }

    const pendingInOtherOrg =
      await getPendingForgeInstallationForUserInOtherOrg({
        userId: user.id,
        orgId,
      })
    if (pendingInOtherOrg) {
      return c.json(
        {
          error: PENDING_INSTALLATION_IN_OTHER_ORG_MESSAGE,
          code: "atlassian_pending_installation_exists",
        },
        409,
      )
    }

    let row: ForgeInstallation
    try {
      row = await upsertPendingForgeInstallation({
        orgId,
        installedByUserId: user.id,
        installOpened: c.req.valid("query").installOpened === "true",
      })
    } catch (error) {
      const dbError = error as { code?: string } | undefined
      if (dbError?.code === "23505") {
        return c.json(
          {
            error: PENDING_INSTALLATION_IN_OTHER_ORG_MESSAGE,
            code: "atlassian_pending_installation_exists",
          },
          409,
        )
      }
      throw error
    }

    return c.json(
      {
        id: row.id,
        orgId: row.orgId,
        cloudId: row.cloudId ?? null,
        status: row.status,
        installedByUserId: row.installedByUserId ?? null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      },
      200,
    )
  })
  .openapi(cancelAtlassianInstallationRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    if (!(await cancelForgeSetupDraft(orgId, connectionId)))
      return c.json(
        {
          error:
            "This Confluence setup has progress. Finish it, or remove it on the Connectors page.",
        },
        409,
      )
    return c.body(null, 204)
  })
  .openapi(getStatusRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const user = c.get("user") as { id: string }
    const connectionId = ConnectionIdQuerySchema.parse({
      connectionId: c.req.query("connectionId") ?? undefined,
    }).connectionId

    const installation = await resolveForgeInstallationForOrg(
      orgId,
      connectionId ?? null,
    )
    if (connectionId && !installation) {
      return c.json({ error: "Unknown Confluence connection" }, 404)
    }

    const [isLinked, isGithubLinked, syncTarget] = await Promise.all([
      hasLinkedAtlassianAccount(user.id),
      orgHasAnyGithubConnection(orgId),
      installation
        ? getConfluenceSyncTargetWithRepoByConnectionId(orgId, installation.id)
        : connectionId
          ? Promise.resolve(undefined)
          : getConfluenceSyncTargetWithRepoByOrgId(orgId),
    ])

    const scopeRows = installation
      ? await listConfluenceSpacesByConnectionId(installation.id)
      : []

    return c.json(
      {
        isLinked,
        isInstalled: installation
          ? forgeConnectionIsInstalled(installation)
          : false,
        installationStatus: installation?.status ?? null,
        isGithubLinked,
        selectedSpaceCount: scopeRows.length,
        syncTargetConfigured: Boolean(syncTarget),
        setupPhase: syncTarget?.setupPhase ?? "draft",
        pendingConfigPullUrl: syncTarget?.pendingConfigPullUrl ?? null,
        pendingConfigPrCreating: syncTarget?.pendingConfigPrCreating ?? false,
        syncTarget: syncTarget
          ? {
              repositoryId: syncTarget.repositoryId,
              repositoryName: syncTarget.repositoryName,
              branch: syncTarget.branch,
            }
          : null,
        selectedSpaces: scopeRows.map((r) => ({
          spaceKey: r.spaceKey,
          spaceName: r.spaceName ?? null,
        })),
      },
      200,
    )
  })
  .openapi(listAvailableSpacesRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const connectionId = ConnectionIdQuerySchema.parse({
      connectionId: c.req.query("connectionId") ?? undefined,
    }).connectionId
    const installed = await getInstalledForgeContext(
      orgId,
      connectionId ?? null,
    )
    if (!installed) {
      return c.json(
        { error: "Forge app is not installed or token is unavailable" },
        409,
      )
    }

    const items = await listSpaces({
      installation: installed.installation,
      token: installed.installation.appSystemToken,
    })
    return c.json({ items }, 200)
  })
  .openapi(listSpacePagesRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const connectionId = c.req.query("connectionId")
    const installed = await getInstalledForgeContext(
      orgId,
      connectionId ?? null,
    )
    if (!installed) {
      return c.json(
        { error: "Forge app is not installed or token is unavailable" },
        409,
      )
    }
    const spaceKey = c.req.param("spaceKey")
    const parentId = c.req.query("parentId")

    if (parentId) {
      const data = await fetchConfluence<{
        results: Array<{
          id: string
          title: string
          spaceId?: string
          parentId?: string
        }>
      }>(
        installed.installation,
        installed.installation.appSystemToken,
        `/wiki/api/v2/pages/${parentId}/children?limit=100`,
      )
      return c.json(
        {
          items: data.results.map((page) => ({
            id: page.id,
            title: page.title,
            spaceId: page.spaceId ?? "",
            parentId: page.parentId,
          })),
        },
        200,
      )
    }

    const space = await getSpaceByKey({
      installation: installed.installation,
      token: installed.installation.appSystemToken,
      spaceKey,
    })
    if (!space) return c.json({ items: [] }, 200)
    const pages = await listTopLevelPages({
      installation: installed.installation,
      token: installed.installation.appSystemToken,
      spaceId: space.id,
      homepageId: space.homepageId,
    })
    return c.json(
      {
        items: pages.results.map((page) => ({
          id: page.id,
          title: page.title,
          spaceId: page.spaceId ?? space.id,
          parentId: page.parentId,
        })),
      },
      200,
    )
  })
  .openapi(searchSpacePagesRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const connectionId = c.req.query("connectionId")
    const installed = await getInstalledForgeContext(
      orgId,
      connectionId ?? null,
    )
    if (!installed) {
      return c.json(
        { error: "Forge app is not installed or token is unavailable" },
        409,
      )
    }
    const spaceKey = c.req.param("spaceKey")
    const q = c.req.query("q")
    if (!q || !q.trim()) return c.json({ items: [] }, 200)
    const items = await searchPages({
      installation: installed.installation,
      token: installed.installation.appSystemToken,
      spaceKey,
      q,
    })
    return c.json({ items }, 200)
  })
  .openapi(postForgeProvisionRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const body = AtlassianForgeProvisionRequestSchema.parse(await c.req.json())
    const inst = await resolveForgeInstallationForOrg(orgId, body.connectionId)
    if (!inst) {
      return c.json({ error: "Unknown Confluence connection" }, 404)
    }
    const host = body.confluenceSiteHost
      .replace(/^https?:\/\//, "")
      .replace(/\/$/, "")
    await patchForgeConnectionTypedConfig(orgId, inst.id, {
      confluenceSiteHost: host,
      forgeScopedApiToken: body.forgeScopedApiToken,
      forgeOperatorEmail: body.forgeOperatorEmail,
      ...(body.confluenceForgeInstallUrl
        ? { confluenceForgeInstallUrl: body.confluenceForgeInstallUrl }
        : {}),
      /** Next GET provision-status should not show the previous run’s failure while the new workflow starts. */
      provisionStatus: "running",
      provisionErrorCode: null,
      provisionStderr: null,
    })
    const orgSlug = c.req.param("orgSlug")
    getLogger().info("Forge provision workflow queued", {
      step: "connectors.atlassian.provision-enqueued",
      message:
        "Forge provision workflow queued (worker runs register → deploy → install)",
      orgSlug,
      orgId,
      connectionId: inst.id,
      confluenceSiteHost: host,
      workflowName: forgeProvision.spec.name,
    })
    void enqueueWorkflow(forgeProvision.spec, {
      orgId,
      orgSlug,
      connectionId: inst.id,
    }).catch((err: unknown) => {
      // The response is sent, so the request logger is sealed: use the module log.
      log.error({
        step: "connectors.atlassian.provision-enqueue",
        connectionId: inst.id,
        error: err instanceof Error ? err.message : String(err),
      })
    })
    return c.json(
      { accepted: true as const, workflowName: forgeProvision.spec.name },
      202,
    )
  })
  .openapi(getForgeProvisionStatusRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const connectionId = c.req.query("connectionId")
    if (!connectionId) {
      return c.json({ error: "connectionId is required" }, 400)
    }
    const inst = await resolveForgeInstallationForOrg(orgId, connectionId)
    if (!inst) {
      return c.json({ error: "Unknown Confluence connection" }, 404)
    }
    const code = inst.provisionErrorCode
    return c.json(
      {
        connectionId: inst.id,
        provisionStatus: inst.provisionStatus,
        provisionErrorCode: code,
        userMessage: code
          ? userMessageForProvisionError(code as ForgeProvisionErrorCode)
          : null,
      },
      200,
    )
  })
  .openapi(deleteAtlassianConnectorRoute, async (c) => {
    if (!c.get("user") || !c.get("session")) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const connectionId = ConnectionIdQuerySchema.parse({
      connectionId: c.req.query("connectionId") ?? undefined,
    }).connectionId
    if (connectionId) {
      const ok = await deleteForgeConnectionById(orgId, connectionId)
      if (!ok) {
        return c.json({ error: "Unknown Confluence connection" }, 404)
      }
    } else {
      await deleteForgeInstallationByOrgId(orgId)
    }
    return c.body(null, 204)
  })
