import { sql } from "drizzle-orm"
import { createError } from "evlog"
import type { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import { RequestError } from "octokit"
import { beforeAll, describe, expect, it, vi } from "vitest"

import { getSystemDb } from "../db/client.js"
import { workspaceChatStreamResponse } from "../domain/conversations/transport.js"
import { refuseGithubAccess } from "../lib/caller-error.js"
import {
  GIT_REMOTE_ACCESS_MESSAGES,
  GitRemoteAccessError,
} from "../services/git/clone-tree.js"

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

vi.mock("../routes/v1/index.js", () => ({
  registerV1Routes: (app: Hono) => {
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
    return app
  },
}))

let app: { request: (path: string) => Response | Promise<Response> }

beforeAll(async () => {
  const { createApp } = await import("./app.js")
  app = createApp()
})

const general = { status: 500, body: { message: "Internal server error" } }
const denied = (status: number) => ({
  status,
  body: { message: GIT_REMOTE_ACCESS_MESSAGES.denied },
})

describe("the answer of a request that fails", () => {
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
