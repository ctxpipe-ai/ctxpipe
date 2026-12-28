import type { OpenAPIHono } from "@hono/zod-openapi"
import { z } from "zod"

import type { AppEnv } from "../../../app/env.js"
import { enqueueConnectionSourcesSync } from "../../../domain/workspace-sources/enqueue.js"
import { BITBUCKET_ORIGIN } from "../../../domain/workspace-sources/providers/git.js"
import { getBitbucketWebhookTarget } from "../../../models/bitbucket-connector.js"
import { getLogger } from "../../../observability/logger.js"
import {
  readBitbucketSignature,
  verifyBitbucketSignature,
} from "../../../services/bitbucket/signature.js"
import {
  type BitbucketSourceEvent,
  bitbucketPullRequestChange,
} from "../../../services/bitbucket/source-event.js"
import { GitRemoteAccessError } from "../../../services/git/clone-tree.js"
import {
  hostRepositoriesAt,
  ingestHostRepositories,
} from "../../../services/git/host-repositories.js"
import { resolvePlainGitTip } from "../../../services/git/plain-git-remote.js"
import { noteResolvedWebhookConnections } from "../attribution.js"

const repositorySchema = z.object({
  repository: z.object({ full_name: z.string() }),
})

const pushSchema = z.object({
  push: z.object({
    changes: z.array(
      z.object({
        // Null for a deleted branch.
        new: z.object({ type: z.string(), name: z.string() }).nullish(),
      }),
    ),
  }),
})

function parseJson(rawBody: Buffer): unknown {
  try {
    return JSON.parse(rawBody.toString("utf8"))
  } catch {
    return undefined
  }
}

/**
 * Start the ingestion of a linked repository after a push to its default
 * branch. The event does not name the default branch, so git tells it. With a
 * token that cannot read the repository, the ingestion starts and fails, and a
 * reconnect starts it again.
 */
async function ingestPush(
  orgId: string,
  repository: string,
  branches: readonly string[],
): Promise<void> {
  const linked = await hostRepositoriesAt(orgId, BITBUCKET_ORIGIN, repository)
  const [first] = linked
  if (!first || !branches.length) return
  let pushed: boolean
  try {
    const tip = await resolvePlainGitTip({ orgId, url: first.gitUrl })
    pushed = !!tip && branches.includes(tip.branch)
  } catch (error) {
    if (!(error instanceof GitRemoteAccessError)) throw error
    pushed = true
  }
  if (pushed) await ingestHostRepositories(orgId, linked, getLogger())
}

/**
 * The admin adds this webhook in Bitbucket with a secret, so the URL names the
 * connection (ADR-095). A push starts the ingestion of the repository, when the
 * organization has it. An event of a merged or declined pull request updates
 * its one mirrored file: the sync reads the pull request again.
 */
export function registerBitbucketWebhookRoute(app: OpenAPIHono<AppEnv>) {
  // The body limit is in `registerWebhookRoutes`, before this handler.
  app.post("/api/v1/webhook/bitbucket/:connectionId", async (c) => {
    const connectionId = c.req.param("connectionId")
    const rawBody = Buffer.from(await c.req.arrayBuffer())
    const signature = readBitbucketSignature(c.req.header("x-hub-signature"))
    const target =
      signature && (await getBitbucketWebhookTarget(connectionId, c.var.env))
    const paths = target
      ? verifyBitbucketSignature(signature, rawBody, target.webhookSecrets)
      : []
    if (!target || !paths.length) return c.json({ error: "Unauthorized" }, 401)
    noteResolvedWebhookConnections([{ orgId: target.orgId, id: connectionId }])

    // The signature does not cover the `X-Event-Key` header, so the kind of the
    // event comes from the signed body.
    const payload = parseJson(rawBody)
    const repository = repositorySchema
      .safeParse(payload)
      .data?.repository.full_name.toLowerCase()
    if (!repository) return c.body(null, 200)
    // A secret counts only for the workspace or repository of its webhook.
    if (
      !paths.some(
        (path) => repository === path || repository.startsWith(`${path}/`),
      )
    )
      return c.json(
        { error: "The secret is saved for another workspace or repository" },
        403,
      )
    const push = pushSchema.safeParse(payload).data?.push
    const change = bitbucketPullRequestChange(payload)
    try {
      if (push)
        await ingestPush(
          target.orgId,
          repository,
          push.changes.flatMap(({ new: ref }) =>
            ref?.type === "branch" ? [ref.name] : [],
          ),
        )
      // One sync applies the events of a window (`mergeEvents`).
      else if (change)
        await enqueueConnectionSourcesSync({
          orgId: target.orgId,
          connectionId,
          provider: "bitbucket",
          event: { changes: [change] } satisfies BitbucketSourceEvent,
        })
    } catch (error) {
      getLogger().error(
        error instanceof Error ? error : new Error(String(error)),
        { step: "bitbucket_webhook.event", connectionId },
      )
      return c.json({ error: "Failed to start the sync" }, 503)
    }
    return c.body(null, 200)
  })
}
