import type { OpenAPIHono } from "@hono/zod-openapi"
import { createRoute, z } from "@hono/zod-openapi"
import { and, eq, inArray } from "drizzle-orm"

import { repositoryRevisionCheckoutKey } from "../../../../shared/workspace-checkout.js"
import type { AppEnv } from "../app/env.js"
import { workspaceLinksRepository } from "../auth/jwt.js"
import { ZOEKT_WEBSERVER_URL } from "../config/paths.js"
import { assertNotInOrgDbContext, withOrgDbContext } from "../db/client.js"
import { repositories, repositoryCheckouts } from "../db/schema.js"
import { hasGitSegment } from "../domain/repositories/paths.js"
import { publishedRepositoryCheckoutKey } from "../domain/repositories/service.js"
import { pinRepos } from "../domain/zoekt/pinManager.js"
import { zoektRepositoryName } from "../domain/zoekt/shardPrefix.js"
import {
  waitUntilZoektReposLoaded,
  ZoektWarmupTimeoutError,
} from "../domain/zoekt/warmup.js"
import { getLogger } from "../observability/logger.js"
import { queryRejectedCode, queryRejectedSchema } from "./errorBody.js"

const SearchRequestSchema = z
  .object({
    Q: z.string().openapi({ example: "needle" }),
    RepoIDs: z.array(z.number()).optional(),
    Opts: z.record(z.string(), z.unknown()).optional(),
  })
  .openapi("SearchRequest")

const SearchResponseSchema = z.record(z.string(), z.unknown())

const searchRoute = createRoute({
  method: "post",
  path: "/search",
  request: {
    body: {
      content: {
        "application/json": {
          schema: SearchRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: SearchResponseSchema,
        },
      },
      description: "Zoekt search result",
    },
    400: {
      content: {
        "application/json": {
          schema: queryRejectedSchema,
        },
      },
      description: "Zoekt rejected the query",
    },
    503: {
      content: {
        "application/json": {
          schema: z.object({ error: z.string() }),
        },
      },
      description:
        "Database or Zoekt not available, or the search index is still loading from the shard store",
    },
  },
})

/**
 * zoekt-webserver rejects a query with `http.Error`: plain text plus a
 * trailing newline. Surface that text so callers can tell a bad query from
 * an outage. The wide event does not include it — Zoekt echoes the query.
 */
async function zoektClientErrorMessage(res: Response): Promise<string> {
  const text = (await res.text()).trim().replace(/\s+/g, " ").slice(0, 300)
  if (!text) return `Zoekt rejected the query (HTTP ${res.status})`
  return `Zoekt rejected the query: ${text}`
}

/**
 * The response keeps only the files of the repositories that the route sent
 * to Zoekt in `RepoIDs` (`searched`: id to Zoekt name), and only their keys in
 * the maps of each repository name. A checkout is a git worktree, so its root
 * has a `.git` file that names the shared clone. Zoekt skips a `.git`
 * directory but indexes that file, so the response drops it. Codesearch never
 * reads or searches inside `.git`.
 */
function searchedFiles(
  record: Record<string, unknown>,
  searched: Map<number, string>,
): Record<string, unknown> {
  const result =
    record.Result && typeof record.Result === "object"
      ? (record.Result as Record<string, unknown>)
      : record
  if (Array.isArray(result.Files))
    result.Files = result.Files.filter(
      (file) =>
        file &&
        typeof file === "object" &&
        typeof file.RepositoryID === "number" &&
        searched.get(file.RepositoryID) === file.Repository &&
        !hasGitSegment(String(file.FileName)),
    )
  const names = new Set(searched.values())
  for (const key of ["RepoURLs", "LineFragments"]) {
    const byName = result[key]
    if (byName && typeof byName === "object")
      result[key] = Object.fromEntries(
        Object.entries(byName).filter(([name]) => names.has(name)),
      )
  }
  return record
}

export function registerSearchRoutes(app: OpenAPIHono<AppEnv>) {
  app.openapi(searchRoute, async (c) => {
    const db = c.get("db")
    if (!db) {
      return c.json({ error: "Database not configured" }, 503)
    }
    const auth = c.get("auth")
    if (!auth) throw new Error("Missing auth context")
    const body = c.req.valid("json")
    // An ingestion run token reads its own `rev:<sha>` checkouts. A Workspace
    // token and a token with no scope read the published checkouts; a
    // Workspace token reads only the repositories that its Workspace links.
    const runRevisions = auth.repositoryRevisions
    const rows = await withOrgDbContext(db, auth.orgId, async (tx) =>
      tx
        .select({
          orgId: repositories.orgId,
          repoId: repositories.id,
          zoektRepoId: repositoryCheckouts.zoektRepoId,
          checkoutKey: repositoryCheckouts.checkoutKey,
          sha: repositoryCheckouts.commitSha,
        })
        .from(repositories)
        .innerJoin(
          repositoryCheckouts,
          and(
            eq(repositoryCheckouts.repositoryId, repositories.id),
            eq(repositoryCheckouts.orgId, auth.orgId),
            runRevisions
              ? inArray(
                  repositoryCheckouts.checkoutKey,
                  runRevisions.map((item) =>
                    repositoryRevisionCheckoutKey(item.sha),
                  ),
                )
              : eq(
                  repositoryCheckouts.checkoutKey,
                  publishedRepositoryCheckoutKey(),
                ),
          ),
        )
        .where(eq(repositories.orgId, auth.orgId)),
    )
    assertNotInOrgDbContext()
    const zoektNameById = new Map(
      rows
        .filter((r) =>
          runRevisions
            ? runRevisions.some(
                (revision) =>
                  revision.repositoryId === r.repoId && revision.sha === r.sha,
              )
            : !auth.workspaceId || workspaceLinksRepository(auth, r.repoId),
        )
        .map((r) => [
          r.zoektRepoId,
          zoektRepositoryName({
            orgId: r.orgId,
            repoId: r.repoId,
            checkoutKey: r.checkoutKey,
          }),
        ]),
    )
    const orgRepoIds = rows.map((r) => r.zoektRepoId)
    const requestedIds =
      body.RepoIDs?.length && body.RepoIDs.length > 0
        ? body.RepoIDs
        : orgRepoIds
    // Never forward another org's zoekt ids — intersect with org-owned rows.
    const repoIds = requestedIds.filter((id) => zoektNameById.has(id))
    if (repoIds.length === 0) return c.json({ Files: [] }, 200)
    const toPin = repoIds.flatMap((zoektRepoId) => {
      const zoektName = zoektNameById.get(zoektRepoId)
      return zoektName ? [{ zoektRepoId, zoektName }] : []
    })

    // One budget for the pin (which can fetch shards from the shard store)
    // and the warm-up, under the backend codesearch tool's 10 s timeout. A
    // fetch that does not finish in time continues, and a retry finds it.
    const budgetMs = 8_000
    const deadline = Date.now() + budgetMs
    const notReady = () =>
      new ZoektWarmupTimeoutError(
        "The search index is loading from the shard store; try again",
      )
    let budgetTimer: ReturnType<typeof setTimeout> | undefined
    try {
      const pinning = pinRepos(toPin)
      pinning.catch(() => {})
      const pinResults = await Promise.race([
        pinning,
        new Promise<never>((_, reject) => {
          budgetTimer = setTimeout(() => reject(notReady()), budgetMs)
        }),
      ])
      const waitForIds = pinResults
        .filter((r) => r.shardCount > 0)
        .map((r) => r.zoektRepoId)
      if (waitForIds.length > 0) {
        const remainingMs = deadline - Date.now()
        if (remainingMs <= 0) throw notReady()
        await waitUntilZoektReposLoaded({
          repoIds: waitForIds,
          baseUrl: ZOEKT_WEBSERVER_URL,
          timeoutMs: remainingMs,
        })
      }
    } catch (error) {
      if (error instanceof ZoektWarmupTimeoutError) {
        return c.json({ error: error.message }, 503)
      }
      getLogger().warn("codesearch.search.pin_failed", {
        step: "codesearch.search.pin_failed",
        error: error instanceof Error ? error.message : String(error),
      })
      return c.json({ error: "Zoekt webserver is unavailable" }, 503)
    } finally {
      clearTimeout(budgetTimer)
    }

    const payload = {
      Q: body.Q,
      RepoIDs: repoIds,
      Opts: body.Opts,
    }
    try {
      const res = await fetch(`${ZOEKT_WEBSERVER_URL}/api/search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
      if (res.status >= 400 && res.status < 500) {
        const error = await zoektClientErrorMessage(res)
        // Zoekt's text can echo the query. The response keeps it for the caller;
        // the wide event gets status and a fixed class only.
        getLogger().warn("codesearch.search.zoekt_rejected", {
          step: "codesearch.search.zoekt_rejected",
          "upstream.status_code": res.status,
          error: "zoekt_query_rejected",
        })
        return c.json({ error, code: queryRejectedCode }, 400)
      }
      if (!res.ok) {
        return c.json(
          { error: `Zoekt webserver is unavailable (HTTP ${res.status})` },
          503,
        )
      }
      const data = (await res.json().catch(() => ({}))) as Record<
        string,
        unknown
      >
      return c.json(
        searchedFiles(
          data,
          new Map(toPin.map((r) => [r.zoektRepoId, r.zoektName])),
        ),
        200,
      )
    } catch {
      return c.json({ error: "Zoekt webserver is unavailable" }, 503)
    }
  })
}
