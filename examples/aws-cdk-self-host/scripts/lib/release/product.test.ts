import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { HttpResponse, http } from "msw"

import { setupFetchMocks } from "../test-msw"
import { Session, callTool, chatTurn } from "./product"

/*
 * A fake stack at the HTTP level: the Better Auth routes with email
 * verification (as 4.x on AWS), MCP at `/mcp`, and the chat stream. The
 * fake checks the `Origin` header and the session cookie, as the backend
 * does.
 */

const origin = "https://r1.selfhost-test.example.com"
const users = new Map<string, { password: string; verified: boolean }>()
const sessions = new Set<string>()
let chatEvents: unknown[] = []

const cookieOf = (request: Request) =>
  /__Secure-better-auth\.session_token=([^;]+)/.exec(
    request.headers.get("cookie") ?? "",
  )?.[1]
const signedIn = (email: string) => {
  const token = `t-${email}`
  sessions.add(token)
  return HttpResponse.json(
    { token, user: { email } },
    {
      headers: {
        "set-cookie": `__Secure-better-auth.session_token=${token}; Path=/; HttpOnly; Secure`,
      },
    },
  )
}

const server = setupFetchMocks(
  http.post(`${origin}/.auth/api/v1/auth/*`, async ({ request, params }) => {
    if (request.headers.get("origin") !== origin)
      return HttpResponse.json(
        { code: "MISSING_OR_NULL_ORIGIN" },
        { status: 403 },
      )
    const body = (await request.json()) as { email: string; password: string }
    const route = (params as { 0: string })[0]
    if (route === "sign-up/email") {
      users.set(body.email, { password: body.password, verified: false })
      return HttpResponse.json({ token: null, user: { email: body.email } })
    }
    if (route === "sign-in/email") {
      const user = users.get(body.email)
      if (!user || user.password !== body.password)
        return HttpResponse.json(
          { code: "INVALID_EMAIL_OR_PASSWORD" },
          { status: 401 },
        )
      if (!user.verified)
        return HttpResponse.json(
          { code: "EMAIL_NOT_VERIFIED" },
          { status: 403 },
        )
      return signedIn(body.email)
    }
    return HttpResponse.json({ code: "NOT_FOUND" }, { status: 404 })
  }),
  http.get(`${origin}/.auth/api/v1/auth/verify-email`, ({ request }) => {
    const email = new URL(request.url).searchParams.get("token") ?? ""
    const user = users.get(email)
    if (!user)
      return HttpResponse.json({ code: "INVALID_TOKEN" }, { status: 401 })
    user.verified = true
    const response = signedIn(email)
    return new HttpResponse(null, {
      status: 302,
      headers: {
        location: "/",
        "set-cookie": response.headers.get("set-cookie") ?? "",
      },
    })
  }),
  http.post(`${origin}/mcp`, async ({ request }) => {
    if (request.headers.get("authorization") !== "Bearer key-1")
      return HttpResponse.json({ error: "unauthorized" }, { status: 401 })
    const call = (await request.json()) as {
      id: number
      params: { name: string }
    }
    const result =
      call.params.name === "search_knowledge"
        ? {
            content: [
              {
                type: "text",
                text: JSON.stringify({ hits: [{ ref: "a.md" }] }),
              },
            ],
          }
        : {
            isError: true,
            content: [
              {
                type: "text",
                text: "The branch main has no knowledge projection",
              },
            ],
          }
    // The stateless server answers with one SSE event.
    return new HttpResponse(
      `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: call.id, result })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    )
  }),
  http.post(`${origin}/release-test/api/v1/conversations`, ({ request }) => {
    const token = cookieOf(request)
    if (
      !token ||
      !sessions.has(token) ||
      request.headers.get("origin") !== origin
    )
      return HttpResponse.json({ error: "unauthorized" }, { status: 401 })
    return new HttpResponse(
      chatEvents.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    )
  }),
)

beforeAll(() => server.enable())
afterAll(() => server.disable())

describe("the product over HTTP", () => {
  test("a sign-up with email verification signs in only after the link", async () => {
    const session = new Session(origin)
    await session.signUp({
      name: "A",
      email: "a@example.com",
      password: "pw-a",
    })

    expect(session.signedIn).toBe(false)
    expect(await session.signIn("a@example.com", "pw-a")).toBe("unverified")

    await session.openLink(
      `${origin}/.auth/api/v1/auth/verify-email?token=a@example.com`,
    )

    expect(session.signedIn).toBe(true)
    expect(await new Session(origin).signIn("a@example.com", "pw-a")).toBe("ok")
  })

  test("a link of another origin is refused", async () => {
    const session = new Session(origin)

    await expect(
      session.openLink(
        "https://attacker.example.net/.auth/api/v1/auth/verify-email?token=x",
      ),
    ).rejects.toThrow("is not of")
  })

  test("an MCP tool result comes from the SSE event; a tool error throws its text", async () => {
    expect(await callTool(origin, "key-1", "search_knowledge", {})).toEqual({
      hits: [{ ref: "a.md" }],
    })
    await expect(
      callTool(origin, "key-1", "list_workspaces", {}),
    ).rejects.toThrow("has no knowledge projection")
    await expect(
      callTool(origin, "key-2", "search_knowledge", {}),
    ).rejects.toThrow("HTTP 401")
  })

  test("a chat turn returns the text of a finished run, and fails on RUN_ERROR or no text", async () => {
    users.set("c@example.com", { password: "pw-c", verified: true })
    const session = new Session(origin)
    await session.signIn("c@example.com", "pw-c")

    chatEvents = [
      { type: "RUN_STARTED" },
      { type: "TEXT_MESSAGE_CONTENT", delta: "The beta " },
      { type: "TEXT_MESSAGE_CONTENT", delta: "dist-tag." },
      { type: "RUN_FINISHED" },
    ]
    expect(await chatTurn(session, "release-test", "ws_1", "q")).toBe(
      "The beta dist-tag.",
    )

    chatEvents = [
      { type: "RUN_STARTED" },
      { type: "RUN_ERROR", error: { message: "no sandbox" } },
    ]
    await expect(
      chatTurn(session, "release-test", "ws_1", "q"),
    ).rejects.toThrow("no sandbox")

    // A stream with no text names the events that it held, so that the
    // report shows where the answer was lost.
    chatEvents = [
      { type: "RUN_STARTED" },
      { type: "STEP_STARTED" },
      { type: "STEP_FINISHED" },
      { type: "RUN_FINISHED" },
    ]
    await expect(
      chatTurn(session, "release-test", "ws_1", "q"),
    ).rejects.toThrow(
      /without an answer \(\d+ bytes; events: RUN_STARTED, STEP_STARTED, STEP_FINISHED, RUN_FINISHED\)/,
    )
  })
})
