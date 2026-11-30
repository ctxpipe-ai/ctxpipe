/*
 * The target checks of a deployed ctxpipe origin (ADR-076, decision 3): the
 * status, the UI, the OAuth metadata, the authorization server, the MCP
 * challenge, the OpenAPI spec and, with an API key, an MCP read. One set for
 * `ctxpipe doctor mcp`, the backend script `validateTarget.ts` and the smoke
 * of the release test. The planned `ctxpipe aws verify` (ADR-076) uses it too.
 *
 * The checks change no row. The only database write is the request counter of
 * the API key (Better Auth), which the MCP read uses.
 *
 * The module has no imports, so it runs under Node, Bun and tsx, and from the
 * npm package (`ctxpipe/checks`). The MCP read speaks JSON-RPC with `fetch`:
 * the MCP SDK would add its server dependencies to each `npx ctxpipe`.
 */

/**
 * The shape of each check result of the `ctxpipe` CLI (ADR-076, decision 2).
 * The target checks give only `pass`, `fail` and `skip`, with `fix.say`. The
 * other statuses and fix fields are for the planned `ctxpipe aws` checks of
 * the deployment needs (CTX-1814), which use the same shape.
 */
export type CheckResult = {
  id: string
  status: "pass" | "fail" | "needs_person" | "warn" | "skip"
  detail: string
  fix?: {
    command?: string
    url?: string
    say?: string
    wait?: string
    byDeploy?: boolean
  }
}

export type TargetCheckOptions = {
  /**
   * The origin of the deploy, for example `https://app.example.com`: the
   * AUTH_BASE_URL of the backend. It must use HTTPS, except on a loopback
   * host. A path is ignored.
   */
  baseUrl: string
  /**
   * Headers for each request to the origin, for example the Cloudflare Access
   * service token (`CF-Access-Client-Id`, `CF-Access-Client-Secret`) of an
   * internal host name. They never go to another origin.
   */
  headers?: Record<string, string>
  /** A personal API key of a test organization. Without it, the MCP read is `skip`. */
  apiKey?: string
  /** The limit of each request. Default 20 000 ms. */
  timeoutMs?: number
}

class CheckFailure extends Error {
  constructor(
    message: string,
    readonly fix?: CheckResult["fix"],
  ) {
    super(message)
  }
}

function assertCheck(
  condition: unknown,
  message: string,
  fix?: CheckResult["fix"],
): asserts condition {
  if (!condition) throw new CheckFailure(message, fix)
}

async function check(
  id: string,
  fn: () => Promise<string>,
): Promise<CheckResult> {
  try {
    return { id, status: "pass", detail: await fn() }
  } catch (error) {
    const detail =
      error instanceof Error && error.name === "TimeoutError"
        ? "the request timed out"
        : error instanceof Error
          ? error.message
          : String(error)
    return {
      id,
      status: "fail",
      detail,
      ...(error instanceof CheckFailure && error.fix ? { fix: error.fix } : {}),
    }
  }
}

const isLoopback = (hostname: string) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(hostname) ||
  hostname.endsWith(".localhost")

const isHttpsUrl = (value: unknown): value is string => {
  if (typeof value !== "string") return false
  try {
    const url = new URL(value)
    return (
      url.protocol === "https:" ||
      (url.protocol === "http:" && isLoopback(url.hostname))
    )
  } catch {
    return false
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The string fields that each type of MCP content block must have. */
const contentFields: Record<string, string[]> = {
  text: ["text"],
  image: ["data", "mimeType"],
  audio: ["data", "mimeType"],
  resource_link: ["uri", "name"],
}

const isContentBlock = (block: unknown): boolean => {
  if (!isObject(block) || typeof block.type !== "string") return false
  if (block.type === "resource")
    return (
      isObject(block.resource) &&
      typeof block.resource.uri === "string" &&
      (typeof block.resource.text === "string" ||
        typeof block.resource.blob === "string")
    )
  const fields = contentFields[block.type]
  return (
    fields !== undefined &&
    fields.every((field) => typeof block[field] === "string")
  )
}

/**
 * The `result` object of the JSON-RPC message `id` in a JSON or a
 * `text/event-stream` body. It throws for an error message, or when the
 * message or its result is missing.
 */
async function rpcResult(
  response: Response,
  id: number,
  method: string,
): Promise<Record<string, unknown>> {
  const text = await response.text()
  const messages: unknown[] = (
    response.headers.get("content-type") ?? ""
  ).includes("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
    : [JSON.parse(text)]
  const message = messages.find(
    (candidate) => isObject(candidate) && candidate.id === id,
  )
  assertCheck(isObject(message), `${method} gave no JSON-RPC message ${id}`)
  if (isObject(message.error))
    throw new CheckFailure(
      `${method} gave an error: ${String(message.error.message)}`,
    )
  assertCheck(isObject(message.result), `${method} gave no result object`)
  return message.result
}

/**
 * Runs the checks against the origin of `baseUrl`, in order, and returns each
 * result. A failed check does not stop the next one. The requests can send
 * credentials, so it throws before the first request when the origin is plain
 * HTTP on a host that is not loopback.
 */
export async function runTargetChecks(
  options: TargetCheckOptions,
): Promise<CheckResult[]> {
  const base = new URL(options.baseUrl).origin
  if (!isHttpsUrl(base))
    throw new Error(
      `Give an https:// origin (http:// only on a loopback host), not ${base}`,
    )
  const metadataPath = "/.well-known/oauth-protected-resource/mcp"
  const protocolVersion = "2025-06-18"
  const initialize = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "ctxpipe-target-checks", version: "1" },
    },
  }
  const setAuthBaseUrl = {
    say: `Set AUTH_BASE_URL of the backend to ${base}, then deploy again.`,
  }

  // Each request has a timeout and follows no redirect: a redirect to another
  // host would send the credentials in the headers to that host. The headers
  // of the options go only to the origin.
  const request = async (
    url: string,
    init: Omit<RequestInit, "headers"> & {
      headers?: Record<string, string>
    } = {},
  ) => {
    const response = await fetch(url, {
      ...init,
      headers: {
        ...(new URL(url).origin === base ? options.headers : {}),
        ...init.headers,
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
      redirect: "manual",
    })
    assertCheck(
      response.status < 300 || response.status > 399,
      `${init.method ?? "GET"} ${new URL(url).pathname} gave the redirect ${response.status}. The checks follow no redirect.`,
    )
    return response
  }
  const mcpPost = (body: unknown, headers: Record<string, string> = {}) =>
    request(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
    })

  const results: CheckResult[] = []
  results.push(
    await check("target.status", async () => {
      const response = await request(`${base}/.status`)
      assertCheck(
        response.status === 200,
        `GET /.status gave ${response.status}`,
      )
      const body = (await response.json()) as { status?: unknown }
      assertCheck(body.status === "ok", `the status is ${String(body.status)}`)
      return "ok"
    }),
  )
  results.push(
    await check("target.ui", async () => {
      const response = await request(`${base}/`)
      assertCheck(response.status === 200, `GET / gave ${response.status}`)
      const bundle =
        /<script type="module"[^>]* src="(\/assets\/[\w.-]+\.js)"/.exec(
          await response.text(),
        )?.[1]
      assertCheck(bundle, "GET / has no module bundle of the UI")
      return `serves ${bundle}`
    }),
  )
  let authorizationServer: string | undefined
  results.push(
    await check("target.oauth_metadata", async () => {
      const response = await request(`${base}${metadataPath}`)
      assertCheck(
        response.status === 200,
        `the metadata gave ${response.status}`,
      )
      const body = (await response.json()) as {
        resource?: unknown
        authorization_servers?: unknown
      }
      // AUTH_BASE_URL of the backend must be this origin, or MCP clients get
      // tokens for another host.
      assertCheck(
        body.resource === `${base}/mcp`,
        `the resource is ${String(body.resource)}, not ${base}/mcp`,
        setAuthBaseUrl,
      )
      const first = Array.isArray(body.authorization_servers)
        ? body.authorization_servers[0]
        : undefined
      assertCheck(
        isHttpsUrl(first),
        "the metadata names no https:// authorization server",
      )
      authorizationServer = first
      return `resource ${body.resource}`
    }),
  )
  results.push(
    await check("target.oauth_server", async () => {
      assertCheck(
        authorizationServer,
        "no authorization server, because the OAuth metadata check failed",
      )
      // RFC 8414: the well-known path goes before the path of the issuer.
      const issuer = new URL(authorizationServer)
      const path = issuer.pathname.replace(/\/$/, "")
      const response = await request(
        `${issuer.origin}/.well-known/oauth-authorization-server${path}`,
      )
      assertCheck(
        response.status === 200,
        `the authorization server metadata gave ${response.status}`,
      )
      const body: unknown = await response.json()
      assertCheck(
        isObject(body),
        "the authorization server metadata is not a JSON object",
      )
      assertCheck(
        body.issuer === authorizationServer,
        `the issuer is ${String(body.issuer)}, not ${authorizationServer}`,
      )
      const missing = [
        "authorization_endpoint",
        "token_endpoint",
        "registration_endpoint",
      ].filter((key) => !isHttpsUrl(body[key]))
      assertCheck(
        missing.length === 0,
        `the authorization server metadata has no https:// ${missing.join(", ")}`,
      )
      return `issuer ${authorizationServer}`
    }),
  )
  results.push(
    await check("target.mcp_challenge", async () => {
      const response = await mcpPost(initialize)
      assertCheck(
        response.status === 401,
        `POST /mcp without a token gave ${response.status}, not 401`,
      )
      const challenge = response.headers.get("www-authenticate") ?? ""
      const metadata = `${base}${metadataPath}`
      assertCheck(
        /^bearer\b/i.test(challenge) &&
          challenge.includes(`resource_metadata="${metadata}"`),
        `the challenge is not a Bearer challenge that names ${metadata}: ${challenge}`,
        setAuthBaseUrl,
      )
      return "401 with the resource metadata of this origin"
    }),
  )
  results.push(
    await check("target.openapi", async () => {
      const response = await request(`${base}/.docs/openapi`)
      assertCheck(response.status === 200, `the spec gave ${response.status}`)
      const body = (await response.json()) as { openapi?: unknown }
      assertCheck(
        typeof body.openapi === "string" && body.openapi.startsWith("3.1"),
        `the spec version is ${String(body.openapi)}`,
      )
      return `OpenAPI ${body.openapi}`
    }),
  )
  const apiKey = options.apiKey?.trim()
  if (!apiKey) {
    results.push({
      id: "target.mcp_read",
      status: "skip",
      detail: "no API key, so no MCP read",
    })
    return results
  }
  results.push(
    await check("target.mcp_read", async () => {
      const auth = { "x-api-key": apiKey }
      const opened = await mcpPost(initialize, auth)
      assertCheck(
        opened.ok,
        `initialize with the API key gave ${opened.status}`,
      )
      const init = await rpcResult(opened, 1, "initialize")
      // The required fields of the MCP InitializeResult.
      assertCheck(
        typeof init.protocolVersion === "string",
        "initialize gave no protocolVersion",
      )
      assertCheck(
        isObject(init.capabilities),
        "initialize gave no capabilities object",
      )
      assertCheck(
        isObject(init.serverInfo) &&
          typeof init.serverInfo.name === "string" &&
          typeof init.serverInfo.version === "string",
        "initialize gave no serverInfo with a name and a version",
      )
      const session = opened.headers.get("mcp-session-id")
      const headers = {
        ...auth,
        "mcp-protocol-version": init.protocolVersion,
        ...(session ? { "mcp-session-id": session } : {}),
      }
      const initialized = await mcpPost(
        { jsonrpc: "2.0", method: "notifications/initialized" },
        headers,
      )
      assertCheck(
        initialized.ok,
        `notifications/initialized gave ${initialized.status}`,
      )
      const call = async (id: number, method: string, params: unknown) => {
        const response = await mcpPost(
          { jsonrpc: "2.0", id, method, params },
          headers,
        )
        assertCheck(response.ok, `${method} gave ${response.status}`)
        return rpcResult(response, id, method)
      }
      const list = await call(2, "tools/list", {})
      assertCheck(Array.isArray(list.tools), "tools/list gave no tools array")
      const names = list.tools.map((tool) =>
        isObject(tool) ? String(tool.name) : "",
      )
      assertCheck(
        names.includes("list_workspaces"),
        `tools/list has no list_workspaces (${names.join(", ")})`,
      )
      // A read through the database and the auth of the API key.
      const result = await call(3, "tools/call", {
        name: "list_workspaces",
        arguments: {},
      })
      assertCheck(result.isError !== true, "list_workspaces gave an error")
      assertCheck(
        Array.isArray(result.content),
        "list_workspaces gave no content array",
      )
      assertCheck(
        result.content.every(isContentBlock),
        "list_workspaces gave a content block that is not an MCP content block",
      )
      return `${names.length} tools; list_workspaces answered`
    }),
  )
  return results
}
