import { OpenAPIHono } from "@hono/zod-openapi"
import { DrizzleQueryError, sql } from "drizzle-orm"
import { createError } from "evlog"
import { HTTPException } from "hono/http-exception"
import { RequestError } from "octokit"
import { beforeAll, describe, expect, it, vi } from "vitest"

import { getSystemDb, initDb } from "../db/client.js"
import { workspaceChatStreamResponse } from "../domain/conversations/transport.js"
import { refuseGithubAccess } from "../lib/caller-error.js"
import {
  GIT_REMOTE_ACCESS_MESSAGES,
  GitRemoteAccessError,
} from "../services/git/clone-tree.js"
import type { AppEnv } from "./env.js"

// The app loads the conversation graph, which builds its model at import time.
vi.hoisted(() => vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key"))

/** Part of each text that must stay out of the answer. */
const INTERNAL = "internal-detail"

/** A read that the database refuses. Its error text has the query and the value. */
const failedRead = () =>
  getSystemDb().execute(sql`select ${INTERNAL}::text::int as n`)

const github = (status: number, text = "") =>
  Promise.reject(
    new RequestError(`${INTERNAL} ${text}`, status, {
      request: { method: "GET", url: "https://api.github.com/x", headers: {} },
    }),
  )

/** What each route of the test app does. */
const kinds: Record<string, () => unknown> = {
  unexpected: () => {
    throw new TypeError(INTERNAL)
  },
  database: failedRead,
  wrapped: () => {
    throw new Error(INTERNAL, { cause: new Error(INTERNAL) })
  },
  "status of another service": () => github(404),
  "own error with no status": () => {
    throw createError({ message: INTERNAL, why: INTERNAL })
  },
  "own error for the caller": () => {
    throw createError({
      message: "The name is in use",
      status: 409,
      why: "Names are unique",
      fix: "Use another name",
      cause: new Error(INTERNAL),
    })
  },
  "request that Hono refuses": () => {
    throw new HTTPException(400, { message: "Malformed JSON in request body" })
  },
  "repository with no access": () => {
    throw new GitRemoteAccessError({ hasCredential: false, stderr: INTERNAL })
  },
  "GitHub 401": () => github(401).catch(refuseGithubAccess),
  "GitHub 403": () => github(403).catch(refuseGithubAccess),
  "GitHub 404": () => github(404).catch(refuseGithubAccess),
  "GitHub rate limit": () =>
    github(403, "API rate limit exceeded").catch(refuseGithubAccess),
  "GitHub failure": () => github(502).catch(refuseGithubAccess),
}

const app = new OpenAPIHono<AppEnv>()

beforeAll(async () => {
  initDb(process.env.DATABASE_URL ?? "")
  const { answerError } = await import("./app.js")
  app.onError(answerError)
  app.get("/error-answer/:kind", async (c) => {
    await kinds[c.req.param("kind")]?.()
    return c.text("no error")
  })
  app.get("/error-answer-chat", (c) =>
    workspaceChatStreamResponse(
      {
        conversationId: "conv_error_answer",
        checkpointNamespace: "",
        prompt: "Hello",
        workspaceId: "ws_error_answer",
        orgId: "org_error_answer",
        source: "ui",
        resolveRuntime: async () => {
          await failedRead()
          return {}
        },
      },
      c.req.raw,
    ),
  )
})

const general = { status: 500, body: { message: "Internal server error" } }
const denied = (status: number) => ({
  status,
  body: { message: GIT_REMOTE_ACCESS_MESSAGES.denied },
})

describe("the answer of a request that fails", () => {
  it("has a database error whose own text holds the query and the value", async () => {
    await expect(failedRead()).rejects.toThrow(DrizzleQueryError)
    await expect(failedRead()).rejects.toThrow(INTERNAL)
  })

  it.each([
    ["unexpected", general],
    ["database", general],
    ["wrapped", general],
    ["status of another service", general],
    ["own error with no status", general],
    ["GitHub rate limit", general],
    ["GitHub failure", general],
    ["GitHub 401", denied(401)],
    ["GitHub 403", denied(403)],
    ["GitHub 404", denied(404)],
    [
      "own error for the caller",
      {
        status: 409,
        body: {
          message: "The name is in use",
          why: "Names are unique",
          fix: "Use another name",
        },
      },
    ],
    [
      "request that Hono refuses",
      { status: 400, body: { message: "Malformed JSON in request body" } },
    ],
    [
      "repository with no access",
      {
        status: 403,
        body: { message: GIT_REMOTE_ACCESS_MESSAGES.noCredential },
      },
    ],
  ])("%s", async (kind, expected) => {
    const res = await app.request(`/error-answer/${encodeURIComponent(kind)}`)
    const text = await res.text()
    expect({ status: res.status, body: JSON.parse(text) }).toEqual(expected)
    expect(text).not.toContain(INTERNAL)
  })

  it("ends a chat turn with the general text when a database read fails", async () => {
    const res = await app.request("/error-answer-chat")
    const text = await res.text()
    expect(text).toContain("The chat turn failed. Send the message again.")
    expect(text).not.toContain(INTERNAL)
    expect(text).not.toContain("select")
  })
})
