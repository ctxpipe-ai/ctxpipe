import { httpInstrumentationMiddleware } from "@hono/otel"
import { OpenAPIHono } from "@hono/zod-openapi"
import { evlog } from "evlog/hono"
import { contextStorage } from "hono/context-storage"
import { cors } from "hono/cors"

import { verifyCodesearchJwt } from "../auth/jwt.js"
import type { Env } from "../config/env.js"
import { createDb } from "../db/client.js"
import {
  runInCheckoutSandbox,
  type SandboxRunner,
  useSandboxRunner,
} from "../domain/sandbox/checkoutSandbox.js"
import { httpWideEventMessage } from "../observability/http-wide-event-message.js"
import {
  applyCodesearchLogContract,
  createEvlogDrain,
} from "../observability/logger.js"
import { registerGraphRoutes } from "../routes/graph.js"
import { registerOpenapiRoutes } from "../routes/openapi.js"
import { registerRepoRoutes } from "../routes/repo.js"
import { registerSearchRoutes } from "../routes/search.js"
import { registerStructuralSearchRoutes } from "../routes/structuralSearch.js"
import type { AppEnv } from "./env.js"

export function useObservability(app: OpenAPIHono<AppEnv>, env?: Env) {
  app.use("*", httpInstrumentationMiddleware())
  app.use("*", cors())
  app.use(contextStorage())
  app.use(
    evlog({
      drain: createEvlogDrain(env),
      enrich: (ctx) => {
        applyCodesearchLogContract(ctx.event as Record<string, unknown>)
        const message = httpWideEventMessage({
          method: ctx.event.method ?? ctx.request?.method,
          path: ctx.event.path ?? ctx.request?.path,
          status: ctx.event.status ?? ctx.response?.status,
        })
        if (message) ctx.event.message = message
      },
    }),
  )
}

/**
 * The codesearch app. Each job starts in the checkout sandbox
 * (`runInCheckoutSandbox`). Only the backend contract server passes
 * `sandbox`: its codesearch is not root, so it runs the test stand-in. Those
 * contracts test the HTTP contract; the codesearch image lane proves the
 * sandbox.
 */
export function createApp(
  env: Env,
  { sandbox }: { sandbox?: SandboxRunner } = {},
) {
  useSandboxRunner(sandbox ?? runInCheckoutSandbox)
  const app = new OpenAPIHono<AppEnv>()
  const db = env.DATABASE_URL ? createDb(env) : null

  useObservability(app, env)
  app.use("*", async (c, next) => {
    c.set("db", db)
    c.set("env", env)
    c.set("auth", null)
    await next()
  })

  const api = new OpenAPIHono<AppEnv>()
  api.use("*", async (c, next) => {
    const verified = await verifyCodesearchJwt({
      env: c.get("env"),
      authorizationHeader: c.req.header("authorization"),
    }).catch(() => null)
    if (!verified) {
      return c.json({ error: "Unauthorized" }, 401)
    }
    c.set("auth", verified)
    return next()
  })
  registerSearchRoutes(api)
  registerRepoRoutes(api)
  registerGraphRoutes(api)
  registerStructuralSearchRoutes(api)
  app.route("/", api)

  registerOpenapiRoutes(app, api)

  return app
}
