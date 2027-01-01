import type { OpenAPIHono } from "@hono/zod-openapi"
import { Webhooks } from "@octokit/webhooks"
import { z } from "zod"

import type { AppEnv } from "../../../app/env.js"
import type { Env } from "../../../config/env.js"
import { withOrgDbContext } from "../../../db/client.js"
import { ensureOrgRepositoryAndIngest } from "../../../domain/workspaces/ensure-org-repository.js"
import { isDefaultBranchPush } from "../../../domain/workspaces/tip-resolve.js"
import { rebindUnboundWorkspaces } from "../../../domain/workspaces/workspace-lifecycle.js"
import { parseGithubConnectionStored } from "../../../lib/connection-config.js"
import { githubRowHasOwnApp } from "../../../models/connection-rows.js"
import {
  getGithubConnectionRowByConnectionId,
  getWebhookSecretForGithubConnection,
  githubAppOwnsInstallation,
  listInstallationsByGithubInstallationId,
  registerInstallationOnConnection,
} from "../../../models/github-installation.js"
import { findRepositoryByGithubInstallation } from "../../../models/repositories.js"
import { getLogger } from "../../../observability/logger.js"
import { startLostAccessRebuilds } from "../../../openworkflow/enqueue-codesearch-rebuild.js"
import { enqueueRepositoryIngestionWorkflow } from "../../../openworkflow/enqueue-repository-ingestion.js"
import { enqueueRequestedTipCheck } from "../../../openworkflow/enqueue-workspace-tip-check.js"
import { noteResolvedWebhookConnections } from "../attribution.js"
import { maybeEnqueueConfluenceSyncOnConfigPush } from "./github-confluence-push.js"
import {
  maybeEnqueueGithubIssueBackfillsOnPermissionsAccepted,
  maybeEnqueueGithubIssueMirror,
} from "./github-issue-mirror-events.js"
import { enqueueKnowledgeBranchRuns } from "./github-knowledge-branch-push.js"
import { maybeActivateLinearSyncOnConfigPush } from "./github-linear-push.js"
import { maybeEnqueueNotionSyncOnConfigPush } from "./github-notion-push.js"
import { maybeActivatePagerdutySyncOnConfigPush } from "./github-pagerduty-push.js"
import { maybeEnqueueGithubPrMirror } from "./github-pr-mirror-events.js"
import { enqueuePushTipChecks } from "./github-push-tip-check.js"
import { maybeEnqueueGithubRepositoryRename } from "./github-repository-rename-events.js"
import { maybeEnqueueUpgradeScanForPullRequest } from "./github-upgrade-pr.js"
import {
  logGithubWebhookNoOrganization,
  logGithubWebhookNoWorkspace,
} from "./github-webhook-miss.js"

const pushPayloadSchema = z.object({
  ref: z.string(),
  before: z.string().optional(),
  after: z.string().optional(),
  repository: z.object({
    full_name: z.string(),
    default_branch: z.string().nullable().optional(),
  }),
  installation: z.object({ id: z.number() }),
  commits: z
    .array(
      z.object({
        added: z.array(z.string()).optional(),
        modified: z.array(z.string()).optional(),
        removed: z.array(z.string()).optional(),
      }),
    )
    .optional(),
})

type GithubWebhookContext = {
  log: AppEnv["Variables"]["log"]
  env: Env
}

type ProcessGithubWebhookOpts = {
  /** Present when a connection-specific secret authenticated the request. */
  connectionId?: string
  /** `X-GitHub-Delivery`; a redelivery keeps it. */
  deliveryId?: string
}

async function githubConnectionAllowsWebhookPayload(input: {
  connectionId: string
  eventName: string
  payload: unknown
}): Promise<boolean> {
  const parsedInstallation = z
    .object({ installation: z.object({ id: z.number() }) })
    .safeParse(input.payload)
  if (!parsedInstallation.success) return true
  const row = await getGithubConnectionRowByConnectionId(input.connectionId)
  if (!row) return false
  noteResolvedWebhookConnections([row])
  const configuredInstallationId = parseGithubConnectionStored(
    row.config as Record<string, unknown>,
  ).installationId
  if (configuredInstallationId !== undefined) {
    return configuredInstallationId === parsedInstallation.data.installation.id
  }

  return (
    input.eventName === "installation" ||
    input.eventName === "installation_repositories"
  )
}

async function registerInstallationFromConnectionWebhook(
  connectionId: string,
  installationId: number,
  ctx: GithubWebhookContext,
  access: { repoFullNames?: string[]; deliveryId: string | undefined },
) {
  const row = await getGithubConnectionRowByConnectionId(connectionId)
  if (!row) {
    ctx.log.info("github_installation_webhook_connection_not_found", {
      connectionId,
    })
    return
  }
  // Only a connection with its own App attaches from its webhook; one on the
  // deployment's App attaches through `POST /github/installation`. A draft's
  // webhook secret is whatever its creator saved, so a signed event proves
  // nothing either: the connection's own App must own the installation.
  if (
    !githubRowHasOwnApp(row, ctx.env) ||
    !(await githubAppOwnsInstallation(row, installationId, ctx.env))
  ) {
    ctx.log.info("github_installation_webhook_installation_not_owned", {
      connectionId,
    })
    return
  }

  await registerInstallationOnConnection({
    orgId: row.orgId,
    connectionId,
    installationId,
    env: ctx.env,
  })
  await rebindUnboundWorkspaces({
    orgId: row.orgId,
    connectionId,
    env: ctx.env,
    log: ctx.log,
    callerChecksTip: true,
  })
  // A repository that lost access indexes again now that it can be back.
  await startLostAccessRebuilds({
    orgId: row.orgId,
    githubConnectionId: connectionId,
    repoFullNames: access.repoFullNames,
    cause: access.deliveryId ?? new Date().toISOString(),
  })
}

async function enqueueIngestionForInstallationRepos(
  installationId: number,
  repoFullName: string,
  ctx: GithubWebhookContext,
  opts?: {
    indexingReason: string | null
    githubConnectionId?: string
  },
) {
  const installationRows = await listInstallationsByGithubInstallationId(
    installationId,
    opts?.githubConnectionId,
    ctx.env,
  )
  if (installationRows.length === 0) {
    return
  }

  noteResolvedWebhookConnections(installationRows)

  for (const installationRow of installationRows) {
    const repository = await withOrgDbContext(installationRow.orgId, () =>
      findRepositoryByGithubInstallation(
        installationRow.orgId,
        repoFullName,
        installationRow.id,
      ),
    )
    if (!repository) {
      continue
    }

    await enqueueRepositoryIngestionWorkflow(
      {
        repositoryId: repository.id,
        orgId: repository.orgId,
        indexingReason: opts?.indexingReason ?? null,
      },
      ctx.log,
    )
  }
}

async function processPushEvent(
  payload: unknown,
  ctx: GithubWebhookContext,
  githubConnectionId?: string,
  deliveryId?: string,
) {
  const parsed = pushPayloadSchema.safeParse(payload)
  if (!parsed.success) {
    return
  }
  const {
    ref,
    repository: repo,
    installation,
    commits,
    before,
    after,
  } = parsed.data
  // Each ingest step pushes a run-scoped ref (ADR-052). Such a push changes
  // no branch, so it starts no tip check, ingestion, or connector sync.
  if (ref.startsWith("refs/ctxpipe/")) return
  const defaultBranch = repo.default_branch
  if (!defaultBranch) {
    return
  }

  await maybeEnqueueConfluenceSyncOnConfigPush({
    installationId: installation.id,
    githubConnectionId,
    repoFullName: repo.full_name,
    ref,
    repository: { full_name: repo.full_name, default_branch: defaultBranch },
    commits,
    before,
    after,
    env: ctx.env,
    log: ctx.log,
  })

  await maybeEnqueueNotionSyncOnConfigPush({
    installationId: installation.id,
    githubConnectionId,
    repoFullName: repo.full_name,
    ref,
    repository: { full_name: repo.full_name, default_branch: defaultBranch },
    commits,
    before,
    after,
    log: ctx.log,
  })
  await maybeActivateLinearSyncOnConfigPush({
    installationId: installation.id,
    githubConnectionId,
    repoFullName: repo.full_name,
    ref,
    commits,
    before,
    after,
    log: ctx.log,
  })
  await maybeActivatePagerdutySyncOnConfigPush({
    installationId: installation.id,
    githubConnectionId,
    repoFullName: repo.full_name,
    ref,
    commits,
    before,
    after,
    log: ctx.log,
  })
  const onDefaultBranch = isDefaultBranchPush(ref, defaultBranch)
  const installationRows = await listInstallationsByGithubInstallationId(
    installation.id,
    githubConnectionId,
    ctx.env,
  )
  const delivery = {
    event: "push",
    installationId: installation.id,
    githubConnectionId,
  }
  if (installationRows.length === 0)
    await logGithubWebhookNoOrganization(delivery, ctx.env, ctx.log)
  else
    await logGithubWebhookNoWorkspace(
      { ...delivery, orgIds: installationRows.map((row) => row.orgId) },
      ctx.log,
    )
  await enqueuePushTipChecks({
    orgIds: installationRows.map((row) => row.orgId),
    repository: repo.full_name,
    ref,
    defaultBranch,
  })
  await enqueueKnowledgeBranchRuns({
    orgIds: installationRows.map((row) => row.orgId),
    repository: repo.full_name,
    ref,
    deliveryId,
    before,
    after,
  })

  if (!onDefaultBranch) return

  await enqueueIngestionForInstallationRepos(
    installation.id,
    repo.full_name,
    ctx,
    { indexingReason: "push", githubConnectionId },
  )
}

const repositoryCreatedSchema = z.object({
  repository: z.object({
    full_name: z.string(),
    clone_url: z.string(),
  }),
  installation: z.object({ id: z.number() }),
})

async function processRepositoryEvent(
  payload: unknown,
  ctx: GithubWebhookContext,
  githubConnectionId?: string,
) {
  const parsed = repositoryCreatedSchema.safeParse(payload)
  if (!parsed.success) {
    return
  }
  const { repository: repo, installation } = parsed.data

  const installationRows = await listInstallationsByGithubInstallationId(
    installation.id,
    githubConnectionId,
    ctx.env,
  )

  noteResolvedWebhookConnections(installationRows)

  for (const installationRow of installationRows) {
    if (
      !installationRow.includeFutureRepos ||
      !installationRow.ingestAllRepositories
    ) {
      continue
    }

    await ensureOrgRepositoryAndIngest({
      orgId: installationRow.orgId,
      gitUrl: repo.clone_url,
      githubConnectionId: installationRow.id,
      log: {
        error: (err) => {
          ctx.log.error(err)
        },
      },
    })
  }
}

async function processInstallationEvent(
  connectionId: string | undefined,
  payload: unknown,
  ctx: GithubWebhookContext,
  deliveryId: string | undefined,
) {
  if (!connectionId) return
  const parsed = z
    .object({
      action: z.string(),
      installation: z.object({ id: z.number() }),
    })
    .safeParse(payload)
  if (!parsed.success) return
  if (parsed.data.action !== "created") return

  await registerInstallationFromConnectionWebhook(
    connectionId,
    parsed.data.installation.id,
    ctx,
    { deliveryId },
  )
}

async function processInstallationRepositoriesEvent(
  connectionId: string | undefined,
  payload: unknown,
  ctx: GithubWebhookContext,
  deliveryId: string | undefined,
) {
  const parsed = z
    .object({
      action: z.string(),
      installation: z.object({ id: z.number() }),
      repositories_added: z
        .array(z.object({ full_name: z.string() }))
        .optional(),
    })
    .safeParse(payload)
  if (!parsed.success) return
  if (parsed.data.action !== "added") return
  const repoFullNames = (parsed.data.repositories_added ?? []).map(
    (repository) => repository.full_name,
  )

  if (!connectionId) {
    if (repoFullNames.length === 0) return
    // The deployment's App names the installation and the added repositories.
    // A user who gives it access to a repository after a Paste expects that
    // Workspace to bind, so rebind for each connection on this installation
    // that uses the App, and check only the added repositories.
    const installations = await listInstallationsByGithubInstallationId(
      parsed.data.installation.id,
      undefined,
      ctx.env,
    )
    for (const installation of installations) {
      await rebindUnboundWorkspaces({
        orgId: installation.orgId,
        connectionId: installation.id,
        env: ctx.env,
        log: ctx.log,
        repoFullNames,
        callerChecksTip: true,
      })
      // A repository that lost access indexes again now that it is back.
      await startLostAccessRebuilds({
        orgId: installation.orgId,
        githubConnectionId: installation.id,
        repoFullNames,
        cause: deliveryId ?? new Date().toISOString(),
      })
    }
    return
  }

  await registerInstallationFromConnectionWebhook(
    connectionId,
    parsed.data.installation.id,
    ctx,
    { repoFullNames, deliveryId },
  )
}

/**
 * An installation event can change the access of each org on the
 * installation: one org can remove a repository that another org uses. Check
 * the access of all of them now, so that no Workspace waits for the hourly
 * check. This is the one check of the event: a rebind before it queues none.
 * Events that come together share a check.
 */
async function enqueueAccessTipChecks(
  payload: unknown,
  ctx: GithubWebhookContext,
  opts: ProcessGithubWebhookOpts | undefined,
) {
  const parsed = z
    .object({ installation: z.object({ id: z.number() }) })
    .safeParse(payload)
  if (!parsed.success) return
  const installations = await listInstallationsByGithubInstallationId(
    parsed.data.installation.id,
    opts?.connectionId,
    ctx.env,
  )
  for (const orgId of new Set(installations.map((row) => row.orgId)))
    await enqueueRequestedTipCheck(orgId, ctx.log)
}

export async function processGithubWebhookPayload(
  eventName: string,
  payload: unknown,
  ctx: GithubWebhookContext,
  opts?: ProcessGithubWebhookOpts,
): Promise<void> {
  switch (eventName) {
    case "ping":
      return
    case "push":
      await processPushEvent(payload, ctx, opts?.connectionId, opts?.deliveryId)
      return
    case "repository":
      await processRepositoryEvent(payload, ctx, opts?.connectionId)
      await maybeEnqueueGithubRepositoryRename({
        payload,
        githubConnectionId: opts?.connectionId,
        deliveryId: opts?.deliveryId,
      })
      return
    case "installation":
      await processInstallationEvent(
        opts?.connectionId,
        payload,
        ctx,
        opts?.deliveryId,
      )
      await maybeEnqueueGithubIssueBackfillsOnPermissionsAccepted({
        payload,
        githubConnectionId: opts?.connectionId,
        deliveryId: opts?.deliveryId,
      })
      await enqueueAccessTipChecks(payload, ctx, opts)
      return
    case "installation_repositories":
      await processInstallationRepositoriesEvent(
        opts?.connectionId,
        payload,
        ctx,
        opts?.deliveryId,
      )
      await enqueueAccessTipChecks(payload, ctx, opts)
      return
    case "pull_request":
      await maybeEnqueueUpgradeScanForPullRequest({
        payload,
        githubConnectionId: opts?.connectionId,
        env: ctx.env,
        log: ctx.log,
      })
      await maybeEnqueueGithubPrMirror({
        eventName,
        payload,
        githubConnectionId: opts?.connectionId,
      })
      return
    case "pull_request_review":
    case "pull_request_review_comment":
      await maybeEnqueueGithubPrMirror({
        eventName,
        payload,
        githubConnectionId: opts?.connectionId,
      })
      return
    // A comment goes to the pull request mirror or to the issue mirror.
    case "issue_comment":
      await maybeEnqueueGithubPrMirror({
        eventName,
        payload,
        githubConnectionId: opts?.connectionId,
      })
      await maybeEnqueueGithubIssueMirror({
        eventName,
        payload,
        githubConnectionId: opts?.connectionId,
      })
      return
    case "issues":
      await maybeEnqueueGithubIssueMirror({
        eventName,
        payload,
        githubConnectionId: opts?.connectionId,
      })
      return
    default:
      return
  }
}

export function registerGithubWebhookRoute(app: OpenAPIHono<AppEnv>) {
  app.post("/api/v1/webhook/github/:connectionId", async (c) => {
    const env = c.get("env")
    const log = c.get("log")
    const connectionId = c.req.param("connectionId")
    const secret = await getWebhookSecretForGithubConnection(connectionId, env)
    // The caller chooses the id in the path. Thus an id with no secret gets the
    // same answer as a wrong signature, and the log keeps the reason.
    if (!secret) {
      getLogger().warn("github_webhook_secret_missing", {
        githubWebhook: { connectionId },
      })
      return c.json({ error: "Unauthorized" }, 401)
    }

    const webhooks = new Webhooks({ secret })
    const rawBody = await c.req.raw.text()
    const signature = c.req.header("x-hub-signature-256")
    const eventName = c.req.header("x-github-event") ?? ""

    if (!signature || !(await webhooks.verify(rawBody, signature))) {
      return c.json({ error: "Unauthorized" }, 401)
    }

    let payload: unknown
    try {
      payload = JSON.parse(rawBody) as unknown
    } catch {
      return c.json({ error: "Bad request" }, 400)
    }

    if (
      !(await githubConnectionAllowsWebhookPayload({
        connectionId,
        eventName,
        payload,
      }))
    ) {
      return c.json({ error: "Unauthorized" }, 401)
    }

    await processGithubWebhookPayload(
      eventName,
      payload,
      { log, env },
      { connectionId, deliveryId: c.req.header("x-github-delivery") },
    )
    return c.body(null, 200)
  })

  app.post("/api/v1/webhook/github", async (c) => {
    const env = c.get("env")
    const log = c.get("log")

    if (!env.GITHUB_WEBHOOK_SECRET) {
      return c.json({ error: "Webhook not configured" }, 503)
    }

    const webhooks = new Webhooks({
      secret: env.GITHUB_WEBHOOK_SECRET,
    })

    const rawBody = await c.req.raw.text()
    const signature = c.req.header("x-hub-signature-256")
    const eventName = c.req.header("x-github-event") ?? ""

    if (!signature || !(await webhooks.verify(rawBody, signature))) {
      return c.json({ error: "Unauthorized" }, 401)
    }

    let payload: unknown
    try {
      payload = JSON.parse(rawBody) as unknown
    } catch {
      return c.json({ error: "Bad request" }, 400)
    }

    await processGithubWebhookPayload(
      eventName,
      payload,
      { log, env },
      { deliveryId: c.req.header("x-github-delivery") },
    )
    return c.body(null, 200)
  })
}
