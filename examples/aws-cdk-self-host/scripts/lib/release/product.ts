/*
 * The product over HTTP, as a browser and an MCP client see it: sign-up,
 * sign-in, the organization, an API key, a repository (3.2.0) or a
 * Workspace (4.x), a chat turn and MCP tool calls. Each call states the
 * route that it uses; the release test runs them against a real stack.
 */

/** A browser session: the cookies of one user against one origin. */
export class Session {
  private readonly cookies = new Map<string, string>()

  constructor(readonly origin: string) {}

  private keep(response: Response): void {
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";")
      const eq = pair?.indexOf("=") ?? -1
      if (!pair || eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      if (value === "" || /max-age=0/i.test(line)) this.cookies.delete(name)
      else this.cookies.set(name, value)
    }
  }

  get signedIn(): boolean {
    return [...this.cookies.keys()].some((name) =>
      name.endsWith("session_token"),
    )
  }

  /** A request with the cookies and the `Origin` that Better Auth requires. */
  async request(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    timeoutMs = 60_000,
  ): Promise<Response> {
    const response = await fetch(new URL(path, this.origin), {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        origin: this.origin,
        cookie: [...this.cookies]
          .map(([name, value]) => `${name}=${value}`)
          .join("; "),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    this.keep(response)
    return response
  }

  async json<T>(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) {
    const response = await this.request(method, path, body, headers)
    const text = await response.text()
    if (!response.ok)
      throw new Error(
        `${method} ${path}: HTTP ${response.status} ${text.slice(0, 300)}`,
      )
    return (text ? JSON.parse(text) : {}) as T
  }

  /** `POST /.auth/api/v1/auth/sign-up/email`. 3.2.0 signs in at once; 4.x first mails a link. */
  signUp(user: { name: string; email: string; password: string }) {
    return this.json<{ token: string | null }>(
      "POST",
      "/.auth/api/v1/auth/sign-up/email",
      {
        ...user,
        callbackURL: "/",
      },
    )
  }

  /** `POST /.auth/api/v1/auth/sign-in/email`. `unverified` when the email needs its link first. */
  async signIn(email: string, password: string): Promise<"ok" | "unverified"> {
    const response = await this.request(
      "POST",
      "/.auth/api/v1/auth/sign-in/email",
      {
        email,
        password,
      },
    )
    const text = await response.text()
    if (response.status === 403 && text.includes("EMAIL_NOT_VERIFIED"))
      return "unverified"
    if (!response.ok)
      throw new Error(`sign-in: HTTP ${response.status} ${text.slice(0, 300)}`)
    return "ok"
  }

  /** Opens the verification link of a mail; the backend signs the user in. */
  async openLink(link: string): Promise<void> {
    const url = new URL(link)
    if (url.origin !== this.origin)
      throw new Error(`The link ${url.origin} is not of ${this.origin}.`)
    const response = await this.request("GET", url.pathname + url.search)
    if (response.status >= 400)
      throw new Error(`GET ${url.pathname}: HTTP ${response.status}`)
  }

  /** `POST /.auth/api/v1/auth/organization/create`. On a version before 4.0.0, the slug must be the construct's `orgSlug`. */
  createOrganization(name: string, slug: string) {
    return this.json<{ id: string; slug: string }>(
      "POST",
      "/.auth/api/v1/auth/organization/create",
      { name, slug },
    )
  }

  /** `GET /.auth/api/v1/auth/organization/list`. */
  organizations() {
    return this.json<{ id: string; slug: string }[]>(
      "GET",
      "/.auth/api/v1/auth/organization/list",
    )
  }

  /**
   * `POST /.auth/api/v1/auth/api-key/create`: a personal key for the
   * organization. 4.x needs the organization header; 3.2.0 ignores it.
   */
  async createApiKey(name: string, organizationId: string): Promise<string> {
    const { key } = await this.json<{ key: string }>(
      "POST",
      "/.auth/api/v1/auth/api-key/create",
      { name },
      { "x-ctxpipe-api-key-organizations": organizationId },
    )
    return key
  }
}

/** A row of `GET /:org/api/v1/repositories` (3.2.0). */
export type Repository = {
  id: string
  name: string
  indexingStatus: string
  indexingError: string | null
}

/** A Workspace of `GET /:org/api/v1/workspaces/:slug` (4.x). */
export type Workspace = {
  id: string
  slug: string
  hydrateStatus: string
  hydrateError: string | null
  desiredSha: string | null
  activeProjectionSha: string | null
  defaultBranch?: string
}

/** One MCP JSON-RPC call over Streamable HTTP at `/mcp`. */
export async function mcpCall(
  origin: string,
  apiKey: string,
  method: string,
  params: unknown,
  query = "",
): Promise<unknown> {
  const response = await fetch(new URL(`/mcp${query}`, origin), {
    method: "POST",
    signal: AbortSignal.timeout(60_000),
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })
  const text = await response.text()
  if (!response.ok)
    throw new Error(
      `MCP ${method}: HTTP ${response.status} ${text.slice(0, 300)}`,
    )
  // A stateless server answers with JSON or with one SSE event.
  const payload = text.trimStart().startsWith("{")
    ? text
    : text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("")
  const message = JSON.parse(payload) as {
    result?: unknown
    error?: { message: string }
  }
  if (message.error) throw new Error(`MCP ${method}: ${message.error.message}`)
  return message.result
}

type ToolResult = {
  isError?: boolean
  content?: { type: string; text?: string }[]
  structuredContent?: unknown
}

/** `tools/call`, with the structured result, or the parsed text of the first content. */
export async function callTool<T>(
  origin: string,
  apiKey: string,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const result = (await mcpCall(origin, apiKey, "tools/call", {
    name,
    arguments: args,
  })) as ToolResult
  const text = result.content?.find((part) => part.type === "text")?.text ?? ""
  if (result.isError) throw new Error(`${name}: ${text.slice(0, 500)}`)
  if (result.structuredContent !== undefined)
    return result.structuredContent as T
  return JSON.parse(text) as T
}

/**
 * One chat turn of a Workspace (`POST /:org/api/v1/conversations`): reads the
 * stream to its end and returns the text of the answer. A stream that ends
 * with `RUN_ERROR`, or with no text, fails; the error names the events of a
 * stream with no text.
 */
export async function chatTurn(
  session: Session,
  org: string,
  workspaceId: string,
  content: string,
): Promise<string> {
  // The agent runs in the sandbox host; a first turn can take minutes.
  const response = await session.request(
    "POST",
    `/${org}/api/v1/conversations`,
    { message: { role: "user", content }, workspaceId },
    {},
    600_000,
  )
  if (!response.ok || !response.body)
    throw new Error(
      `chat: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`,
    )
  const raw = await response.text()
  let answer = ""
  let finished = false
  const events: string[] = []
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue
    let event: {
      type?: string
      delta?: string
      error?: { message?: string }
      message?: string
    }
    try {
      event = JSON.parse(line.slice(5).trim())
    } catch {
      continue
    }
    if (event.type) events.push(event.type)
    if (event.type === "TEXT_MESSAGE_CONTENT") answer += event.delta ?? ""
    if (event.type === "RUN_FINISHED") finished = true
    if (event.type === "RUN_ERROR")
      throw new Error(
        `chat: RUN_ERROR ${event.error?.message ?? event.message ?? ""}`,
      )
  }
  if (!finished || answer.trim() === "")
    throw new Error(
      `chat: the stream ended without an answer (${raw.length} bytes; events: ${events.join(", ")})`,
    )
  return answer
}
