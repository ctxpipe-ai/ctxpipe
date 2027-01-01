import { OpenAPIHono } from "@hono/zod-openapi"
import { sql } from "drizzle-orm"
import { createError, initLogger } from "evlog"
import { HTTPException } from "hono/http-exception"
import { RequestError } from "octokit"
import { beforeAll, describe, expect, it, vi } from "vitest"

import { getSystemDb, initDb } from "../db/client.js"
import { workspaceChatStreamResponse } from "../domain/conversations/transport.js"
import { resolveWorkspaceChatTurnRuntime } from "../domain/workspaces/workspace-chat-turn-runtime.js"
import { flushEvlog } from "../observability/logger.js"
import { refuseGithubAccess } from "../routes/v1/refuse-github-access.js"
import {
  GIT_REMOTE_ACCESS_MESSAGES,
  GitRemoteAccessError,
} from "../services/git/clone-tree.js"
import type { AppEnv } from "./env.js"

// The app loads the conversation graph, which builds its model at import time.
vi.hoisted(() => vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key"))

/** Part of each text that must stay out of the answer. */
const INTERNAL = "internal-detail"
/** A value with a line that looks like a line of a stack. */
const VALUE = `${INTERNAL}\n    at ${INTERNAL}`
const GENERAL = { message: "Internal server error" }
const DENIED = { message: GIT_REMOTE_ACCESS_MESSAGES.denied }

/** A read that Postgres refuses. Its error text has the query and the value. */
const failedRead = () =>
  getSystemDb().execute(sql`select ${VALUE}::text::int as n`)

const thrown = (error: unknown) => () => Promise.reject(error)

const github = (
  status: number,
  { text = "", headers = {} }: { text?: string; headers?: object } = {},
) =>
  new RequestError(`${INTERNAL} ${text}`, status, {
    request: { method: "GET", url: "https://api.github.com/x", headers: {} },
    response: {
      status,
      url: "https://api.github.com/x",
      headers: headers as Record<string, string>,
      data: {},
    },
  })

const route = (error: unknown) => () =>
  Promise.reject(error).catch(refuseGithubAccess)

const abortError = new DOMException(INTERNAL, "AbortError")

let answerError: typeof import("./app.js").answerError

/** The answer of an app with the error handler of ctxpipe, when `work` fails. */
async function answer(work: () => Promise<unknown>, init?: RequestInit) {
  const app = new OpenAPIHono<AppEnv>()
  app.onError(answerError)
  app.get("/", async (c) => {
    await work()
    return c.text("no error")
  })
  const res = await app.request("/", init)
  const text = await res.text()
  expect(text).not.toContain(INTERNAL)
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

/** What the client of a chat reads, when the start of its turn fails. */
async function chatText(work: () => Promise<unknown>) {
  const text = await workspaceChatStreamResponse({
    conversationId: "conv_error_answer",
    checkpointNamespace: "",
    prompt: "Hello",
    workspaceId: "ws_error_answer",
    orgId: "org_error_answer",
    source: "ui",
    resolveRuntime: async () => {
      await work()
      return {}
    },
  }).text()
  expect(text).not.toContain(INTERNAL)
  return text
}

beforeAll(async () => {
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL is required for this integration test")
  initDb(process.env.DATABASE_URL)
  answerError = (await import("./app.js")).answerError
})

it("has a read that Postgres refuses, with the value in the error text", async () => {
  // 22P02: invalid text representation.
  await expect(failedRead()).rejects.toMatchObject({
    message: expect.stringContaining(INTERNAL),
    cause: { code: "22P02" },
  })
})

describe("the answer of a request that fails", () => {
  it.each<[string, () => Promise<unknown>, number, object]>([
    ["unexpected error", thrown(new TypeError(INTERNAL)), 500, GENERAL],
    ["database error", failedRead, 500, GENERAL],
    [
      "wrapped error",
      thrown(new Error(INTERNAL, { cause: new Error(INTERNAL) })),
      500,
      GENERAL,
    ],
    ["status of another service", thrown(github(404)), 500, GENERAL],
    [
      "own error with no status",
      thrown(createError({ message: INTERNAL, why: INTERNAL })),
      500,
      GENERAL,
    ],
    ["abort with a client that is there", thrown(abortError), 500, GENERAL],
    ["GitHub failure in a route", route(github(502)), 500, GENERAL],
    [
      "GitHub rate limit in a route, by its text",
      route(github(403, { text: "API rate limit exceeded" })),
      500,
      GENERAL,
    ],
    [
      "GitHub rate limit in a route, by its header",
      route(github(403, { headers: { "retry-after": "60" } })),
      500,
      GENERAL,
    ],
    ["GitHub 401 in a route", route(github(401)), 401, DENIED],
    ["GitHub 403 in a route", route(github(403)), 403, DENIED],
    ["GitHub 404 in a route", route(github(404)), 404, DENIED],
    [
      "own error for the caller",
      thrown(
        createError({
          message: "The name is in use",
          status: 409,
          why: "Names are unique",
          fix: "Use another name",
          cause: new Error(INTERNAL),
        }),
      ),
      409,
      {
        message: "The name is in use",
        why: "Names are unique",
        fix: "Use another name",
      },
    ],
    [
      "request that Hono refuses",
      thrown(
        new HTTPException(400, { message: "Malformed JSON in request body" }),
      ),
      400,
      { message: "Malformed JSON in request body" },
    ],
    [
      "repository with no access",
      thrown(
        new GitRemoteAccessError({ hasCredential: false, stderr: INTERNAL }),
      ),
      403,
      { message: GIT_REMOTE_ACCESS_MESSAGES.noCredential },
    ],
  ])("%s", async (_name, work, status, body) => {
    expect(await answer(work)).toEqual({ status, body })
  })

  it("gives an empty 499 when the client went away", async () => {
    expect(
      await answer(thrown(abortError), { signal: AbortSignal.abort() }),
    ).toEqual({ status: 499, body: null })
  })
})

describe("a chat turn that fails", () => {
  it("gives the general text for a failed read, and logs the cause", async () => {
    const events: unknown[] = []
    initLogger({
      pretty: false,
      silent: true,
      drain: (ctx) => {
        events.push(ctx.event)
      },
    })
    try {
      const text = await chatText(failedRead)
      expect(text).toContain("The chat turn failed. Send the message again.")
      expect(text).not.toContain("select")
      await flushEvlog()
      expect(events).toContainEqual(
        expect.objectContaining({
          step: "workspace-chat-run-error",
          conversationId: "conv_error_answer",
          turnId: expect.any(String),
          error: expect.stringContaining("Postgres error 22P02"),
        }),
      )
      const line = events.find(
        (event) =>
          (event as { step?: string }).step === "workspace-chat-run-error",
      )
      expect(JSON.stringify(line)).not.toContain(INTERNAL)
    } finally {
      initLogger({ enabled: false })
    }
  })

  it("keeps the text of a Workspace with no default branch yet", async () => {
    expect(
      await chatText(() =>
        resolveWorkspaceChatTurnRuntime({
          conversation: {
            id: "conv_error_answer",
            orgId: "org_error_answer",
            workspaceId: "ws_error_answer",
            lastBranch: null,
            baseBranch: null,
          },
          workspace: {
            id: "ws_error_answer",
            orgId: "org_error_answer",
            workspaceRepositoryUrl: "https://github.com/acme/docs",
            githubConnectionId: null,
            writeStatus: "unknown",
            desiredSha: null,
            desiredDefaultBranch: null,
          },
        }),
      ),
    ).toContain("Workspace chat needs a captured default branch")
  })
})
