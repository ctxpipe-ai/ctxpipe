import type { OpenAPIHono } from "@hono/zod-openapi"
import { z } from "zod"

import type { AppEnv } from "../../../app/env.js"
import { enqueueConnectionSourcesSync } from "../../../domain/workspace-sources/enqueue.js"
import { GITLAB_ORIGIN } from "../../../domain/workspace-sources/providers/git.js"
import { getGitlabWebhookTarget } from "../../../models/gitlab-connector.js"
import { getLogger } from "../../../observability/logger.js"
import {
  hostRepositoriesAt,
  ingestHostRepositories,
} from "../../../services/git/host-repositories.js"
import {
  readGitlabWebhookSignature,
  verifyGitlabWebhookSignature,
} from "../../../services/gitlab/signature.js"
import {
  type GitlabSourceEvent,
  gitlabItemChange,
} from "../../../services/gitlab/source-event.js"
import { noteResolvedWebhookConnections } from "../attribution.js"

const pushEventSchema = z.object({
  object_kind: z.literal("push"),
  ref: z.string(),
  project: z.object({
    path_with_namespace: z.string(),
    default_branch: z.string(),
  }),
})

const projectSchema = z.object({
  project: z.object({ path_with_namespace: z.string() }),
})

function parseJson(rawBody: Buffer): unknown {
  try {
    return JSON.parse(rawBody.toString("utf8"))
  } catch {
    return undefined
  }
}

/**
 * The admin adds this webhook in GitLab, and GitLab makes its signing token,
 * so the URL names the connection (ADR-085). A push to the default branch
 * starts the ingestion of the repository, when the organization has it. With a
 * revoked token, the ingestion of a private repository fails, and a reconnect
 * starts it again. A merge request, issue or comment event updates the one
 * mirrored file of its item.
 */
export function registerGitlabWebhookRoute(app: OpenAPIHono<AppEnv>) {
  // The body limit is in `registerWebhookRoutes`, before this handler.
  app.post("/api/v1/webhook/gitlab/:connectionId", async (c) => {
    const connectionId = c.req.param("connectionId")
    const rawBody = Buffer.from(await c.req.arrayBuffer())
    const signature = readGitlabWebhookSignature((name) => c.req.header(name))
    const target =
      signature && (await getGitlabWebhookTarget(connectionId, c.var.env))
    const paths = target
      ? verifyGitlabWebhookSignature(signature, rawBody, target.signingTokens)
      : []
    if (!target || !paths.length) return c.json({ error: "Unauthorized" }, 401)
    noteResolvedWebhookConnections([{ orgId: target.orgId, id: connectionId }])

    // The signature does not cover the `X-Gitlab-Event` header, so the event
    // name comes from the signed body.
    const payload = parseJson(rawBody)
    // A signing token counts only for the project or group that it was saved for.
    const project = projectSchema
      .safeParse(payload)
      .data?.project.path_with_namespace.toLowerCase()
    if (!project) return c.body(null, 200)
    if (
      !paths.some((path) => project === path || project.startsWith(`${path}/`))
    )
      return c.json(
        { error: "The signing token is saved for another project or group" },
        403,
      )
    const push = pushEventSchema.safeParse(payload).data
    const change = gitlabItemChange(payload)
    try {
      if (push && push.ref === `refs/heads/${push.project.default_branch}`)
        await ingestHostRepositories(
          target.orgId,
          await hostRepositoriesAt(
            target.orgId,
            GITLAB_ORIGIN,
            push.project.path_with_namespace,
          ),
          getLogger(),
        )
      // One sync applies the item events of a window (`mergeEvents`).
      else if (change)
        await enqueueConnectionSourcesSync({
          orgId: target.orgId,
          connectionId,
          provider: "gitlab",
          event: { changes: [change] } satisfies GitlabSourceEvent,
        })
    } catch (error) {
      getLogger().error(
        error instanceof Error ? error : new Error(String(error)),
        { step: "gitlab_webhook.event", connectionId },
      )
      return c.json({ error: "Failed to start the sync" }, 503)
    }
    return c.body(null, 200)
  })
}
